import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiChatRequest, AiChatThread, AiModelRef } from '../types'
import { chatStore } from './persistence/chatStore'
import { budgetHold, recordRequest } from './usageBudgets'
import { applyGeneratedTitle, readChat } from './threads'
import { backendApi, withBackgroundOperation } from './runtime'
import { compileInstructionRoots } from './configuration/instructions'
import { readInstructionNote } from './configuration/markdown'
import { effectiveSettings, linkRefused } from './configuration/settings'
import { providerRequest } from './runtimes/model'

const active = new WeakMap<object, Set<string>>()
export function meaningfulNamingContent(thread: AiChatThread): string | null {
  for (const message of thread.messages) {
    if (message.role !== 'user' || message.error || message.ingestionState === 'pending') continue
    const text = (message.displayContent || message.content).trim()
    if (text && !/^\/(start|clear|reset|help|model|profile|guard)\b/i.test(text) && !/^\[(?:attachment|sticker|audio|video)(?:\s[^\]]*)?\]$/i.test(text)) return text.slice(0, 4000)
  }
  return null
}

export function normalizeGeneratedTitle(value: string): string | null {
  const title = value.trim().replace(/^['"“”«»]+|['"“”«»]+$/g, '').replace(/^#+\s*/, '').replace(/[.!。]+$/, '').trim()
  if (!title || /[\r\n\u0000-\u001f]/.test(title) || [...title].length > 40 || title.split(/\s+/).length > 4 || /\[\[|```|https?:\/\//.test(title)) return null
  return title
}

export async function generateChatName(root: string, chatId: string, model?: AiModelRef, api: PluginBackendOperationContext['api'] = backendApi()): Promise<boolean> {
  const backend = backendApi(), settings = await effectiveSettings(root, api)
  if (!settings.automaticChatNaming || !model || linkRefused(settings, 'chatNaming')) return false
  const thread = await readChat(root, chatId, api)
  if (!thread || thread.titleOrigin !== 'fallback') return false
  const content = meaningfulNamingContent(thread)
  if (!content) return false
  const store = chatStore(api)
  // The chat keeps its first words as its title until a later turn may name it.
  if (await budgetHold(store)) return false
  const instructions = await compileInstructionRoots([settings.instructions.chatNaming], reference => readInstructionNote(root, reference, api))
  const requestId = crypto.randomUUID()
  const request: AiChatRequest = { provider: model.provider, connectionId: model.connectionId, model: model.model, requestId, messages: [{ role: 'system', content: instructions.text }, { role: 'user', content: `Name the conversation described by this source data:\n${JSON.stringify({ request: content })}` }], maxTokens: 512, temperature: 0.2, origin: 'harness', operation: 'assistant.chat-name', conversationId: chatId }
  let timer: ReturnType<typeof setTimeout> | undefined, late = false
  try {
    const response = await Promise.race([
      api.ai.complete(providerRequest(request)),
      // valley-plugin: timeout of one chat-naming request after a turn (30 s), cleared when it settles
      new Promise<never>((_, reject) => { timer = setTimeout(() => { late = true; reject(new Error('Automatic chat naming timed out')) }, 30000) }),
    ]).catch(async error => { if (late) await recordRequest(store, request, {}); throw error })
    await recordRequest(store, request, response, response)
    const title = normalizeGeneratedTitle(response.text)
    if (!title || backendApi() !== backend) return false
    return applyGeneratedTitle(root, chatId, title, { title: thread.title, revision: thread.titleRevision ?? 0 }, api)
  } finally { clearTimeout(timer); await api.ai.cancel(requestId).catch(() => undefined) }
}

export function scheduleChatNaming(root: string, chatId: string, model?: AiModelRef, api: PluginBackendOperationContext['api'] = backendApi()): void {
  const pending = active.get(api) ?? new Set<string>()
  active.set(api, pending)
  if (pending.has(chatId)) return
  pending.add(chatId)
  void withBackgroundOperation(root, () => generateChatName(root, chatId, model, api)).catch(error => {
    api.rpc.emit('naming.error', { chatId, error: error instanceof Error ? error.message : String(error) })
  }).finally(() => pending.delete(chatId))
}
