import type { AiChatThread, AssistantConfig, ChannelInfo, CustomCommand, ReasoningEffort } from '../../types'
import { parseModelPickerCallback } from '../../channelCallbacks'
import { BUILTIN_COMMANDS, effortChoice, expandCommand, helpText, matchModel, resolveCommand, skillsText, type BuiltinCommand, type CommandSurface, type ModelOption, type SurfaceCommandName, type Translate } from '../../commands/registry'
import { invokedSkillText, skillEntry, type Skill } from '../skills'
import { acceptsSender } from '../channels/senders'

/** What a command may change or read; the backend wires each to the conversation's persisted state. */
export interface ConversationCommandPorts {
  config(): Promise<AssistantConfig>
  /** The user's custom commands (`commands/<name>.md`). */
  commands(): Promise<CustomCommand[]>
  /** The skills this conversation may run (enabled, and what they require is there). */
  skills(): Promise<Skill[]>
  /** What a switched-on skill of that name needs that this conversation lacks (`web`, `project`), when it is one. */
  missing?(name: string): Promise<'web' | 'project' | undefined>
  /** The reasoning levels the conversation's model supports (empty when it supports none or no model resolves). */
  efforts(model: AiChatThread['model']): ReasoningEffort[]
  update(patch: Partial<Pick<AiChatThread, 'model' | 'reasoningEffort' | 'title' | 'titleOrigin' | 'titleRevision' | 'mode' | 'plan'>>): Promise<void>
  clear(): Promise<void>
  /** A text summary of the conversation's context and tokens (`/usage` in a channel). */
  usage(): Promise<string>
  reply(text: string): Promise<void>
  buttons?(text: string, choices: Array<{ label: string; value: string }>): Promise<void>
  text: Translate
}
export interface ConversationCommandInput {
  text: string
  callbackData?: string
  thread: AiChatThread
  channel?: ChannelInfo
  /** The sender of a channel message; a state-changing command needs the authenticated one. */
  actor?: { senderId?: string; chatType?: string }
  /** Typed in Valley, also in a chat that shows in Telegram or WhatsApp: the app's own user, who needs no sender check. */
  place?: 'valley'
}
export type ConversationCommandResult =
  | { handled: true }
  /** Send `text` to the model; `display` is what the transcript shows when it differs (a skill's instructions are not shown). */
  | { handled: false; text: string; display?: string; skill?: Skill }
  /** `/compact [focus]`: compact the conversation now. */
  | { handled: false; compact: { focus?: string } }

/** Built-ins a sender other than the authenticated one may still use: they only read. */
const READ_ONLY = new Set<BuiltinCommand['name']>(['help', 'start', 'skills', 'usage'])

/**
 * The sender of a channel message is authenticated for a state-changing command by the same gate every channel message
 * passes (`acceptsSender`): the chat's own person in a listed private chat, or a listed sender. A message without a sender
 * never is. The gate already keeps everyone else out; this is the command's own check of the same rule.
 */
export function authenticatedSender(thread: Pick<AiChatThread, 'chatRef'>, channel: Pick<ChannelInfo, 'allowFrom'> | undefined, actor: ConversationCommandInput['actor']): boolean {
  if (!thread.chatRef || !actor?.senderId) return false
  return acceptsSender({ chatRef: thread.chatRef, senderId: actor.senderId, chatType: actor.chatType }, channel?.allowFrom ?? [])
}

export const surfaceOf = (thread: AiChatThread): CommandSurface => thread.source === 'telegram' || thread.source === 'whatsapp' ? thread.source : 'app'

export const modelOptions = (config: AssistantConfig): ModelOption[] => config.connections.filter(connection => connection.configured)
  .flatMap(connection => connection.models.map(model => ({ connectionId: connection.id, provider: connection.provider, model: model.id, label: model.label || model.id })))

type Handler = (arg: string, context: { input: ConversationCommandInput; ports: ConversationCommandPorts; surface: CommandSurface }) => Promise<ConversationCommandResult>
const done = { handled: true } as const

/**
 * The backend's handlers, one per command the channels offer; typed with the registry so a command added there without a
 * handler here does not compile. In-app commands reach these too when a turn's text is a command (Workflow, CLI).
 */
const handlers: Record<SurfaceCommandName<'telegram'> | SurfaceCommandName<'whatsapp'>, Handler> = {
  plan: async (arg, { ports, input }) => {
    await ports.update({ mode: 'plan', ...(input.thread.plan ? { plan: { ...input.thread.plan, status: 'changes' } } : {}) })
    if (arg) return { handled: false, text: arg }
    await ports.reply(ports.text('assistant.command.reply.plan'))
    return done
  },
  clear: async (_arg, { ports }) => { await ports.clear(); await ports.reply(ports.text('assistant.command.reply.cleared')); return done },
  compact: async arg => ({ handled: false, compact: arg ? { focus: arg } : {} }),
  model: async (arg, { ports, input }) => {
    const config = await ports.config(), options = modelOptions(config)
    const sendChoices = async (label: string, choices: Array<{ label: string; value: string }>) => {
      const max = input.channel?.type === 'whatsapp' ? 3 : 20
      const eligible = choices.filter(choice => new TextEncoder().encode(choice.value).length <= 64 && choice.label.length <= (input.channel?.type === 'whatsapp' ? 20 : 256))
      if (ports.buttons && eligible.length) await ports.buttons(label, eligible.slice(0, max))
    }
    const callback = input.callbackData ? parseModelPickerCallback(input.callbackData) : null
    if (callback?.kind === 'provider') {
      const choices = options.filter(option => option.connectionId === callback.provider || option.provider === callback.provider)
      await ports.reply(choices.length ? ports.text('assistant.command.reply.models', { models: choices.map(option => `${option.connectionId}:${option.model}`).join(', ') }) : ports.text('assistant.command.reply.noModels'))
      await sendChoices(ports.text('assistant.command.reply.pickModel'), choices.map(option => ({ label: option.model, value: `mdls:${option.connectionId}:${option.model}` })))
      return done
    }
    const query = callback?.kind === 'set' ? `${callback.provider}:${callback.model}` : arg
    if (!query) {
      const current = input.thread.model ? `${input.thread.model.connectionId ?? input.thread.model.provider}:${input.thread.model.model}` : 'Auto'
      await ports.reply(ports.text('assistant.command.reply.model', { model: current }))
      await sendChoices(ports.text('assistant.command.reply.pickConnection'), config.connections.filter(connection => connection.configured && connection.models.length).map(connection => ({ label: connection.label || connection.provider, value: `mdlp:${connection.id}` })))
      return done
    }
    const choice = matchModel(query, options)
    if (choice.kind === 'auto') { await ports.update({ model: null, ...(ports.efforts(null).includes(input.thread.reasoningEffort!) ? {} : { reasoningEffort: undefined }) }); await ports.reply(ports.text('assistant.command.reply.modelSet', { model: 'Auto' })) }
    else if (choice.kind === 'unknown') await ports.reply(ports.text('assistant.command.reply.unknownModel', { model: query }))
    else if (choice.kind === 'ambiguous') await ports.reply(ports.text('assistant.command.reply.ambiguousModel', { models: choice.options.map(option => `${option.connectionId}:${option.model}`).join(', ') }))
    else {
      const model = { provider: choice.option.provider, connectionId: choice.option.connectionId, model: choice.option.model }
      await ports.update({ model, ...(ports.efforts(model).includes(input.thread.reasoningEffort!) ? {} : { reasoningEffort: undefined }) })
      await ports.reply(ports.text('assistant.command.reply.modelSet', { model: `${model.connectionId}:${model.model}` }))
    }
    return done
  },
  effort: async (arg, { ports, input }) => {
    const levels = ports.efforts(input.thread.model), choice = effortChoice(arg, levels)
    if (choice.kind === 'default') { await ports.update({ reasoningEffort: undefined }); await ports.reply(ports.text('assistant.command.reply.effortDefault')) }
    else if (choice.kind === 'set') { await ports.update({ reasoningEffort: choice.effort }); await ports.reply(ports.text('assistant.command.reply.effortSet', { effort: choice.effort })) }
    else await ports.reply(levels.length ? ports.text(choice.kind === 'missing' ? 'assistant.command.reply.effortLevels' : 'assistant.command.reply.effortUnsupported', { effort: arg, levels: ['default', ...levels].join(', ') }) : ports.text('assistant.command.reply.effortNone'))
    return done
  },
  rename: async (arg, { ports, input }) => {
    const title = [...arg.replace(/\s+/g, ' ').trim()].slice(0, 60).join('')
    if (!title) { await ports.reply(ports.text('assistant.command.reply.renameMissing')); return done }
    await ports.update({ title, titleOrigin: 'manual', titleRevision: (input.thread.titleRevision ?? 0) + 1 })
    await ports.reply(ports.text('assistant.command.reply.renamed', { title }))
    return done
  },
  usage: async (_arg, { ports }) => { await ports.reply(await ports.usage()); return done },
  // A channel's /stop is handled when it arrives (it never waits behind the turn it stops); one reaching a turn has nothing left to stop.
  stop: async (_arg, { ports }) => { await ports.reply(ports.text('assistant.command.reply.nothingToStop')); return done },
  skills: async (_arg, { ports }) => { await ports.reply(skillsText((await ports.skills()).map(skillEntry), ports.text)); return done },
  help: async (_arg, { ports, input, surface }) => { await ports.reply(helpText(surface, (await ports.skills()).map(skillEntry), await customScope(ports, input), ports.text)); return done },
  start: async (_arg, { ports, input, surface }) => { await ports.reply(`${ports.text('assistant.command.reply.welcome')}\n\n${helpText(surface, (await ports.skills()).map(skillEntry), await customScope(ports, input), ports.text)}`); return done }
}

/** The built-ins the channels (and backend turns) handle. */
export const CHANNEL_COMMANDS = Object.keys(handlers) as Array<keyof typeof handlers>

/** Custom commands as one surface sees them: the chat's, then the connection's, then the user's notes; built-in names are never shadowed. */
async function customScope(ports: ConversationCommandPorts, input: ConversationCommandInput): Promise<CustomCommand[]> {
  const builtins = new Set<string>(BUILTIN_COMMANDS.map(command => command.name)), merged = new Map<string, CustomCommand>()
  for (const command of [...await ports.commands(), ...(input.channel?.commands ?? []), ...(input.thread.commands ?? [])]) if (!builtins.has(command.name.toLowerCase())) merged.set(command.name.toLowerCase(), command)
  return [...merged.values()]
}

/**
 * Runs a typed command for a conversation: built-ins change persisted state and answer locally; skills and custom
 * commands become the text of the turn. Text that is not a command (`/etc/hosts …` included) goes to the model as it is.
 */
export async function dispatchConversationCommand(input: ConversationCommandInput, ports: ConversationCommandPorts): Promise<ConversationCommandResult> {
  const surface = input.place === 'valley' ? 'app' : surfaceOf(input.thread)
  if (input.callbackData) {
    if (!parseModelPickerCallback(input.callbackData)) { await ports.reply(ports.text('assistant.command.reply.expired')); return done }
    if (surface !== 'app' && !authenticatedSender(input.thread, input.channel, input.actor)) { await ports.reply(ports.text('assistant.command.reply.notAuthenticated', { command: 'model' })); return done }
    return handlers.model('', { input, ports, surface })
  }
  const skills = (await ports.skills()).map(skillEntry)
  const resolved = resolveCommand(input.text, { surface: surface === 'app' ? 'telegram' : surface, skills, custom: { chat: input.thread.commands, channel: input.channel?.commands, overall: await ports.commands() } })
  if (!resolved) return { handled: false, text: input.text }
  if (resolved.kind === 'unknown') {
    const missing = await ports.missing?.(resolved.name)
    await ports.reply(missing ? ports.text(`assistant.command.reply.skillNeeds.${missing}`, { command: resolved.name }) : ports.text('assistant.command.reply.unknown', { command: resolved.name }))
    return done
  }
  if (resolved.kind === 'unavailable') { await ports.reply(ports.text(surface === 'app' ? 'assistant.command.reply.composerOnly' : 'assistant.command.reply.appOnly', { command: resolved.command.name })); return done }
  if (resolved.kind === 'custom') return { handled: false, text: expandCommand(resolved.command, resolved.arg), display: input.text }
  if (resolved.kind === 'skill') {
    const skill = (await ports.skills()).find(value => value.name === resolved.skill.name)!
    return { handled: false, text: invokedSkillText(skill, resolved.arg), display: input.text, skill }
  }
  const name = resolved.command.name as keyof typeof handlers
  if (surface !== 'app' && !READ_ONLY.has(name) && !authenticatedSender(input.thread, input.channel, input.actor)) { await ports.reply(ports.text('assistant.command.reply.notAuthenticated', { command: name })); return done }
  return handlers[name](resolved.arg, { input, ports, surface })
}
