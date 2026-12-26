import type { PluginBackendCommandContext } from '@valley/plugin-sdk'

export type CommandHandler = (input: unknown, context: PluginBackendCommandContext) => Promise<unknown>

/**
 * The exports `ui.commands` in config.json names. They load with the entry, before the backend itself (`entry.ts`), so
 * each looks its handler up when it is called. Valley refuses a name `api.rpc.handle` takes too.
 */
let handlers: Readonly<Record<string, CommandHandler>> = {}
export function bindCommandHandlers(next: Readonly<Record<string, CommandHandler>>): () => void {
  handlers = next
  return () => { if (handlers === next) handlers = {} }
}
const command = (name: string): CommandHandler => async (input, context) => {
  const run = handlers[name]
  if (!run) throw Object.assign(new Error('Assistant is not running'), { code: 'PROVIDER_UNAVAILABLE', outcome: 'not-applied', retryable: false })
  return run(input, context)
}

export const sessionSnapshotCommand = command('sessionSnapshotCommand')
export const sessionSubmitCommand = command('sessionSubmitCommand')
export const sessionStopCommand = command('sessionStopCommand')
export const sessionResumeCommand = command('sessionResumeCommand')
export const sessionQueueCommand = command('sessionQueueCommand')
export const sessionSteerCommand = command('sessionSteerCommand')
export const sessionCompactCommand = command('sessionCompactCommand')
export const sessionPlanCommand = command('sessionPlanCommand')
export const sendMessageCommand = command('sendMessageCommand')
export const stopChatCommand = command('stopChatCommand')
export const askCommand = command('askCommand')
export const providersReloadCommand = command('providersReloadCommand')

export const listChatsCommand = command('listChatsCommand')
export const readChatCommand = command('readChatCommand')
export const createChatCommand = command('createChatCommand')
export const renameChatCommand = command('renameChatCommand')
export const setChatPinnedCommand = command('setChatPinnedCommand')
export const updateChatCommand = command('updateChatCommand')
export const updatePropertiesCommand = command('updatePropertiesCommand')
export const clearChatCommand = command('clearChatCommand')
export const deleteChatCommand = command('deleteChatCommand')

export const configurationReadCommand = command('configurationReadCommand')
export const configurationPatchCommand = command('configurationPatchCommand')
export const configurationStatusCommand = command('configurationStatusCommand')
export const configurationNoteCommand = command('configurationNoteCommand')
export const configurationNoteSetCommand = command('configurationNoteSetCommand')
export const configurationLinkCommand = command('configurationLinkCommand')
export const configurationConversationCommand = command('configurationConversationCommand')
export const configurationConversationSetCommand = command('configurationConversationSetCommand')
export const configurationProjectCommand = command('configurationProjectCommand')
export const configurationProjectSetCommand = command('configurationProjectSetCommand')
export const configurationProfilesCommand = command('configurationProfilesCommand')
export const configurationProfileCommand = command('configurationProfileCommand')
export const configurationProfileSaveCommand = command('configurationProfileSaveCommand')
export const configurationProfileDeleteCommand = command('configurationProfileDeleteCommand')
export const configurationCommandsCommand = command('configurationCommandsCommand')
export const configurationCommandsSetCommand = command('configurationCommandsSetCommand')
export const configurationChannelsCommand = command('configurationChannelsCommand')
export const configurationChannelsSetCommand = command('configurationChannelsSetCommand')
export const configurationRulesCommand = command('configurationRulesCommand')
export const configurationRuleSetCommand = command('configurationRuleSetCommand')

// Beside the runs. Valley calls these with the envelope of the run, under the same names registered in `index.ts`.
export const sendMessageReconcile = command('sendMessageReconcile')
export const askText = command('askText')
export const providersReloadText = command('providersReloadText')
export const chatRevision = command('chatRevision')
export const chatUndo = command('chatUndo')
export const chatPropertiesRevision = command('chatPropertiesRevision')
export const chatPropertiesUndo = command('chatPropertiesUndo')
export const sessionQueueRevision = command('sessionQueueRevision')
export const sessionPlanRevision = command('sessionPlanRevision')
export const configurationSettingsRevision = command('configurationSettingsRevision')
export const configurationNoteRevision = command('configurationNoteRevision')
export const configurationConversationRevision = command('configurationConversationRevision')
export const configurationProjectRevision = command('configurationProjectRevision')
export const configurationProfileRevision = command('configurationProfileRevision')
export const configurationCommandsRevision = command('configurationCommandsRevision')
export const configurationChannelsRevision = command('configurationChannelsRevision')
export const configurationRuleRevision = command('configurationRuleRevision')
