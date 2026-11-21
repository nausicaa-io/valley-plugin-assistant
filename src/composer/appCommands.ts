import { BUILTIN_COMMANDS, effortChoice, matchModel, type ModelOption, type SurfaceCommandName } from '../commands/registry'
import { conversationMarkdown } from '../commands/transcript'
import { uiText } from '../localization'
import type { AiChatThread, AiConnectionStatus, ReasoningEffort } from '../types'

/** What the composer's built-in commands act on: the store's persisted state and the page's own controls. */
export interface AppCommandContext {
  thread: AiChatThread | null
  /** A turn of this conversation is running (or waiting on an approval). */
  busy: boolean
  connections: readonly AiConnectionStatus[]
  /** The reasoning levels of the model the next turn uses. */
  efforts: readonly ReasoningEffort[]
  store: {
    startPlanning(): Promise<void>
    send(text: string): Promise<void>
    newChat(projectId?: string): void
    stop(id?: string): void
    clearChat(id: string): Promise<void>
    renameChat(id: string, title: string): Promise<void>
    setModelOverride(model: { provider: string; model: string; connectionId?: string } | null): void
    setReasoningEffort(effort?: ReasoningEffort): void
  }
  /** Whether the conversation is saved (has a folder); an unsaved new chat has nothing to compact or export. */
  saved: boolean
  compact(conversationId: string, focus?: string): Promise<{ outcome: string }>
  exportChat(conversationId: string): Promise<{ path: string }>
  openFile(path: string): void
  openModelMenu(): void
  /** Opens the conversation chip's popover; false when the chat has no usage yet. */
  openUsage(): boolean
  copy(text: string): Promise<boolean>
  /** Opens the slash menu again: all commands, or only the skills. */
  showMenu(group?: 'skills'): void
}

/** A refusal shown under the composer; the draft stays so it can be corrected. */
export class CommandRefused extends Error {}
/** A harmless outcome a command reports (nothing to compact, nothing running): a quiet notice row under the composer, never an error. */
export class CommandNotice extends CommandRefused {}
const refuse = (key: string, params?: Record<string, string | number>): never => { throw new CommandRefused(uiText(key, params)) }
const notice = (key: string, params?: Record<string, string | number>): never => { throw new CommandNotice(uiText(key, params)) }

export const modelOptionsOf = (connections: readonly AiConnectionStatus[]): ModelOption[] => connections.filter(connection => connection.configured)
  .flatMap(connection => connection.models.map(model => ({ connectionId: connection.id, provider: connection.provider, model: model.id, label: model.label || model.id })))

/** A handler may return a quiet notice to show under the composer (what a command did that is not otherwise visible). */
type Handler = (arg: string, context: AppCommandContext) => Promise<string | void> | string | void

/** The composer's handlers, one per command of the app surface; the registry's type makes a missing one a compile error. */
export const APP_COMMANDS: Record<SurfaceCommandName<'app'>, Handler> = {
  plan: async (arg, context) => {
    await context.store.startPlanning()
    if (arg) await context.store.send(arg)
  },
  new: (_arg, context) => context.store.newChat(context.thread?.projectId),
  clear: async (_arg, context) => {
    if (!context.thread) return
    context.store.stop(context.thread.id)
    await context.store.clearChat(context.thread.id)
  },
  compact: async (arg, context) => {
    if (!context.thread || !context.saved || !context.thread.messages.length) notice('assistant.command.reply.compactNothing')
    const result = await context.compact(context.thread!.id, arg || undefined)
    if (result.outcome === 'nothing') notice('assistant.command.reply.compactNothing')
    if (result.outcome === 'failed') refuse('assistant.command.reply.compactFailed')
  },
  model: (arg, context) => {
    if (!arg) { context.openModelMenu(); return }
    const choice = matchModel(arg, modelOptionsOf(context.connections))
    if (choice.kind === 'auto') context.store.setModelOverride(null)
    else if (choice.kind === 'set') context.store.setModelOverride({ provider: choice.option.provider, model: choice.option.model, connectionId: choice.option.connectionId })
    else if (choice.kind === 'ambiguous') refuse('assistant.command.reply.ambiguousModel', { models: choice.options.map(option => `${option.connectionId}:${option.model}`).join(', ') })
    else refuse('assistant.command.reply.unknownModel', { model: arg })
  },
  effort: (arg, context) => {
    const choice = effortChoice(arg, context.efforts)
    if (choice.kind === 'default') context.store.setReasoningEffort(undefined)
    else if (choice.kind === 'set') context.store.setReasoningEffort(choice.effort)
    else if (!context.efforts.length) refuse('assistant.command.reply.effortNone')
    else refuse(choice.kind === 'missing' ? 'assistant.command.reply.effortLevels' : 'assistant.command.reply.effortUnsupported', { effort: arg, levels: ['default', ...context.efforts].join(', ') })
  },
  rename: async (arg, context) => {
    if (!arg.trim()) refuse('assistant.command.reply.renameMissing')
    if (!context.thread) return
    await context.store.renameChat(context.thread.id, arg)
  },
  usage: (_arg, context) => { if (!context.openUsage()) notice('assistant.command.reply.noUsage') },
  stop: (_arg, context) => {
    if (!context.busy || !context.thread) notice('assistant.command.reply.nothingToStop')
    context.store.stop(context.thread!.id)
  },
  copy: async (_arg, context) => {
    if (!context.thread?.messages.length) notice('assistant.command.reply.nothingToExport')
    const copied = await context.copy(conversationMarkdown(context.thread!, { user: uiText('assistant.command.transcript.user'), assistant: uiText('assistant.command.transcript.assistant') }))
    if (!copied) refuse('assistant.command.reply.copyFailed')
    return uiText('assistant.command.reply.copied')
  },
  export: async (_arg, context) => {
    if (!context.thread || !context.saved || !context.thread.messages.length) notice('assistant.command.reply.nothingToExport')
    const { path } = await context.exportChat(context.thread!.id)
    context.openFile(path)
  },
  skills: (_arg, context) => context.showMenu('skills'),
  help: (_arg, context) => context.showMenu()
}

/** Runs a built-in typed in the composer; a command refused while the chat is running says so before anything changes. */
export async function runAppCommand(name: SurfaceCommandName<'app'>, arg: string, context: AppCommandContext): Promise<string | undefined> {
  if (context.busy && BUILTIN_COMMANDS.find(command => command.name === name)?.busy === 'refused') refuse('assistant.command.reply.busy', { command: name })
  return await APP_COMMANDS[name](arg, context) || undefined
}
