// What plugin format 6 declares (config.json `ui`, `tools`): Valley shows and runs it without asking this code, so each
// name in it must be one the code really answers.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json'
import config from '../config.json'
import en from '../locales/en.json'
import de from '../locales/de.json'
import es from '../locales/es.json'
import fr from '../locales/fr.json'
import zh from '../locales/zh-CN.json'
import * as backendModule from '../src/backend/entry'
import * as uiModule from '../src/index'
import { commandContracts, declaredCommands } from './commandContracts'

interface Beside { revisionMethod?: string; undoMethod?: string; reconcileMethod?: string; textMethod?: string; noRevision?: string; atomic?: boolean; revisionRequirements?: Array<{ argument: string; inspectionCommand: string }>; requiresHumanApproval?: boolean; renamedFrom?: string[] }
const commands = declaredCommands as Array<(typeof declaredCommands)[number] & Beside>
const catalogs = { en, de, es, fr, 'zh-CN': zh } as Record<string, Record<string, string>>
const walk = (value: unknown, visit: (key: string, value: unknown, owner: Record<string, unknown>) => void): void => {
  if (Array.isArray(value)) for (const item of value) walk(item, visit)
  else if (value && typeof value === 'object') for (const [key, child] of Object.entries(value)) { visit(key, child, value as Record<string, unknown>); walk(child, visit) }
}
const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const file = join(directory, entry.name)
  return entry.isDirectory() ? entry.name === 'backend' ? [] : sources(file) : /\.tsx?$/.test(entry.name) ? [readFileSync(file, 'utf8')] : []
})

describe('what plugin format 6 declares', () => {
  it('names handlers the backend exports, also the ones beside a command', () => {
    const named = commands.flatMap(command => [command.run.handler, command.revisionMethod, command.undoMethod, command.reconcileMethod, command.textMethod]).filter(name => name !== undefined)
    expect(named.length).toBeGreaterThan(40)
    for (const name of named) expect(backendModule, name).toHaveProperty(name, expect.any(Function))
  })

  it('names views the interface exports and routes, commands and values it declares', () => {
    const views = Object.keys(config.ui.views).map(name => `${manifest.id}/${name}`), routes = Object.keys(config.ui.routes), published = config.ui.published.map(value => value.id)
    for (const view of Object.values(config.ui.views)) expect(uiModule, view.export).toHaveProperty(view.export)
    expect(Object.keys(config.ui.views)).toHaveLength(8)
    for (const { view } of [...Object.values(config.uiSlots), ...Object.values(config.ui.routes), ...config.ui.propertiesSegments, { view: config.settingsView }]) expect(views).toContain(view)
    for (const { route } of [...config.ui.bookmarks, ...config.ui.searchCards, ...commands.flatMap(command => command.run.route ? [{ route: command.run.route }] : [])]) expect(routes).toContain(route)
    for (const id of [...config.ui.bookmarks.map(entry => entry.capture), ...config.ui.propertiesSegments.map(entry => entry.values.id), ...config.ui.footerDetails.map(entry => entry.values.id)]) expect(published).toContain(id)
    for (const { command } of config.tools) expect(commands.map(entry => entry.id)).toContain(command)
  })

  it('declares every field of Valley\'s state the interface reads', () => {
    const read = sources(join(__dirname, '../src')).flatMap(source => [
      ...[...source.matchAll(/getState\(\)\??\.(\w+)/g)].map(match => match[1]),
      ...[...source.matchAll(/subscribeState\(\[([^\]]*)\]/g)].flatMap(match => [...match[1].matchAll(/'(\w+)'/g)].map(field => field[1]))
    ])
    expect(new Set(read)).toEqual(new Set(config.ui.state))
  })

  it('labels everything in all five languages, with the English text as the fallback', () => {
    let labels = 0
    walk(config, (key, value, owner) => {
      if (!/^(label|title|description|hint)Key$/.test(key) || typeof value !== 'string') return
      labels++
      for (const [language, catalog] of Object.entries(catalogs)) expect(catalog[value], `${language}: ${value}`).toBeTruthy()
      const fallback = owner[key.slice(0, -3)]
      if (key === 'labelKey' && fallback !== undefined) expect(fallback, value).toBe(en[value as keyof typeof en])
    })
    expect(labels).toBeGreaterThan(60)
    for (const command of commands) expect(command, command.id).toMatchObject({ label: expect.any(String), labelKey: expect.any(String), description: expect.any(String) })
  })

  it('says for every command that writes which revision it compares, or why there is none', () => {
    for (const command of commands.filter(entry => entry.sideEffect !== 'read')) expect(Number(command.revisionMethod !== undefined) + Number(command.noRevision !== undefined), command.id).toBe(1)
    for (const command of commands) {
      if (command.undoMethod) expect(command.revisionMethod, command.id).toBeTruthy()
      for (const { argument, inspectionCommand } of command.revisionRequirements ?? []) {
        expect((command.input!.schema as { required: string[] }).required, command.id).toContain(argument)
        expect(commands.find(entry => entry.id === inspectionCommand), command.id).toMatchObject({ sideEffect: 'read' })
      }
    }
  })

  it('keeps a submitted turn and every change of the configuration behind the person\'s approval, with the input shown', () => {
    const asks = commands.filter(command => command.requiresHumanApproval).map(command => command.id)
    // Valley hides the input of a `sensitive` command on the approval card. No input here holds a secret, and nobody approves one unseen.
    expect(commands.filter(command => 'sensitive' in command).map(command => command.id)).toEqual([])
    expect(asks).toEqual(['session.submit', 'configuration.policy.patch', 'configuration.note.set', 'configuration.link', 'configuration.conversation.set', 'configuration.project.set', 'configuration.profile.save', 'configuration.profile.delete', 'configuration.commands.set', 'configuration.channels.set', 'configuration.rule.set'])
    expect(commands.filter(command => command.id.startsWith('configuration.') && command.sideEffect !== 'read' && !command.requiresHumanApproval).map(command => command.id)).toEqual(['configuration.patch'])
    // The model gets reads and the one way to write to a conversation; a tool never changes a setting.
    expect(config.tools.map(tool => tool.command)).toEqual(['listChats', 'readChat', 'session.snapshot', 'configuration.read', 'configuration.status', 'send-message'])
  })

  it('compiles a distinct input and output contract for every background command', () => {
    expect(commandContracts).toHaveLength(42)
    expect(new Set(commands.map(command => command.id)).size).toBe(commands.length)
    for (const entry of commandContracts) expect(entry.output({ unexpected: 'not an owner result' }), entry.command.id).toBe(false)
  })

  it('keeps the names of 2.2 that did not only repeat another command', () => {
    expect(Object.fromEntries(commands.flatMap(command => command.renamedFrom ? [[command.id, command.renamedFrom]] : []))).toEqual({ listChats: ['list-chats'], readChat: ['read-chat'], clearChat: ['clear-chat'], deleteChat: ['delete-chat'] })
    expect(commands.map(command => command.id)).toEqual(expect.arrayContaining(['open', 'new-chat', 'ask', 'open-chat', 'create-chat', 'update-chat', 'update-properties', 'stop-chat', 'providers-reload', 'send-message']))
  })

  it('stays within the schema rules of format 6 and names no folder of the former id', () => {
    walk(config.ui, key => { expect(key).not.toBe('propertyNames') })
    for (const command of commands) for (const schema of [command.input?.schema, command.outputSchema]) if (schema) expect(JSON.stringify(schema).length, command.id).toBeLessThan(65_536)
    expect(JSON.stringify(config)).not.toContain('plugins/data/assistant')
    expect(manifest).toMatchObject({ apiVersion: 6, id: 'nausicaa.assistant', publisher: 'nausicaa', replaces: ['assistant'], sdk: '^9.1.0' })
  })
})
