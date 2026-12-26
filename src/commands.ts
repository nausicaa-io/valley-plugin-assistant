import { uiText } from './localization'
import type { ValleyPluginApi } from './api'
import type { AiChatThread, CustomCommand } from './types'

import { supportedEfforts } from './models'
import { getStore } from './store'

const refused = (code: string, message: string): Error => Object.assign(new Error(message), { code, outcome: 'not-applied' as const, retryable: false })
const invalid = (message: string): Error => refused('INVALID_INPUT', message)
const object = (raw: unknown): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(uiText('assistant.error.inputObject'))
  return raw as Record<string, unknown>
}
const text = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) throw invalid(uiText('assistant.error.fieldRequired', { field: name }))
  return value.trim()
}

export async function readConversation(api: ValleyPluginApi, id: string): Promise<AiChatThread> {
  const store = getStore(api)
  const active = store.getSnapshot().active
  const retained = store.retainedThread(id) ?? (active?.id === id ? active : undefined)
  if (retained) return retained
  const result = await api.assistant.readChat(id)
  if (!result.ok) throw new Error(result.error || uiText('assistant.error.readConversation'))
  if (!result.data?.thread?.id) throw refused('CONVERSATION_NOT_FOUND', uiText('assistant.error.missingConversation'))
  return result.data.thread
}

function chatPatch(raw: unknown): Partial<AiChatThread> {
  const values = object(raw)
  if (!Object.keys(values).length || Object.keys(values).some((key) => !['title', 'pinned', 'model', 'profileId', 'commands'].includes(key))) throw invalid(uiText('assistant.error.editableProperties'))
  const patch: Partial<AiChatThread> = {}
  if ('title' in values) patch.title = text(values.title, 'title')
  if ('pinned' in values) {
    if (typeof values.pinned !== 'boolean') throw invalid(uiText('assistant.error.pinnedBoolean'))
    patch.pinned = values.pinned
  }
  for (const key of ['profileId'] as const) if (key in values) {
    if (typeof values[key] !== 'string' && values[key] !== null) throw invalid(uiText('assistant.error.nullableString', { field: key }))
    patch[key] = typeof values[key] === 'string' && values[key] ? values[key] : undefined
  }
  if ('model' in values) {
    if (values.model === null) patch.model = null
    else {
      const model = object(values.model)
      patch.model = { provider: text(model.provider, 'model.provider'), model: text(model.model, 'model.model'), ...(model.connectionId ? { connectionId: text(model.connectionId, 'model.connectionId') } : {}) }
    }
  }
  if ('commands' in values) {
    if (!Array.isArray(values.commands)) throw invalid(uiText('assistant.error.commandsArray'))
    patch.commands = values.commands.map((raw) => {
      const command = object(raw)
      return { name: text(command.name, 'command.name'), prompt: text(command.prompt, 'command.prompt'), ...(typeof command.description === 'string' ? { description: command.description } : {}) } satisfies CustomCommand
    })
  }
  return patch
}

/** A change of a conversation's settings made in the interface; the command of the same name runs in the backend. */
export async function updateConversation(api: ValleyPluginApi, id: string, patch: Partial<AiChatThread>): Promise<{ value: AiChatThread }> {
  const store = getStore(api)
  const values = chatPatch(Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value === undefined ? null : value])))
  if (store.getSnapshot().busy) throw refused('CONVERSATION_BUSY', uiText('assistant.error.waitEdit'))
  const before = await readConversation(api, id)
  const after = { ...before, ...values, ...('title' in values ? { titleOrigin: 'manual' as const, titleRevision: (before.titleRevision ?? 0) + 1 } : {}), updatedAt: Date.now() }
  if ('model' in values && !supportedEfforts(after.model, store.getSnapshot().config?.connections).includes(after.reasoningEffort!)) after.reasoningEffort = undefined
  await store.saveThread(after)
  await store.reloadThreads()
  if (store.getSnapshot().active?.id === id) await store.openChat(id, false)
  return { value: after }
}
