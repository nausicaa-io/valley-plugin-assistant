import { z } from 'zod'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { PluginBackendCommandContext, PluginBackendOperationContext } from '@valley/plugin-sdk'
import type { AiChatThread } from '../types'
import type { TurnSubmission } from '../contracts/execution'
import { parseModelValue, supportedEfforts } from '../models'
import { route } from '../router'
import { PLUGIN_ID } from '../identity'
import { configurationHandlers } from './configuration'
import { configurationDomainHandlers } from './configuration/domainCommands'
import { defaultProfileOf, effectiveSettings, readSettingsDocument, saveSettings, settingsPatchSchema } from './configuration/settings'
import { runDetailed } from './engine'
import { touchesEffects } from './engine/coordinator'
import type { AssistantRuntime } from './engine/service'
import { chatStore } from './persistence/chatStore'
import { REALM_ROOT, backendApi, t } from './runtime'
import { listConnections, profileRevision, readConfig, ruleRevision } from './store'
import { captureChat, chatProperties, chatPropertiesSchema, chatRevision, clearChat, deleteChat, listChats, readChat, restoreChat, saveChat, updateChatProperties, type ChatProperties } from './threads'
import { transportValue } from './transport'
import { budgetHold } from './usageBudgets'

type Owner = PluginBackendOperationContext['api']
type Run = (input: unknown, owner: Owner, context: PluginBackendCommandContext) => Promise<unknown>
/** What Valley sends beside a run: the run's input or its undo snapshot, and the run itself. */
interface Envelope { input?: unknown; snapshot?: unknown; value?: unknown; execution?: { id?: string; expectedRevision?: unknown } }
type Operation = (envelope: Envelope, owner: Owner, context: PluginBackendOperationContext) => Promise<unknown>

interface Ports {
  runtime: AssistantRuntime
  accepted<T>(operation: () => Promise<T>, turn?: boolean): Promise<T>
  submit(input: TurnSubmission, context: PluginBackendOperationContext, owner: Owner): Promise<unknown>
}

const refused = (code: string, message: string): Error => Object.assign(new Error(message), { code, outcome: 'not-applied' as const, retryable: false })
const digest = (value: unknown): string => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))))
const conversation = z.object({ conversationId: z.string().min(1).max(256) }).strict()
const chat = z.object({ id: z.string().min(1).max(256) }).strict()
const properties = chatPropertiesSchema.omit({ reasoningEffort: true }).partial().strict().refine(value => Object.keys(value).length > 0, 'Name at least one property')
const subject = z.object({ pluginId: z.string(), item: z.object({ id: z.string().min(1).max(256) }).passthrough() }).passthrough()
const propertiesUndo = z.object({ id: z.string().min(1).max(256), before: chatPropertiesSchema.partial().strict() }).strict()
const parse = <T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T => {
  const result = schema.safeParse(input ?? {})
  if (!result.success) throw refused('INVALID_INPUT', result.error.issues[0]?.message ?? 'Invalid input')
  return result.data
}
const missing = () => refused('CONVERSATION_NOT_FOUND', t('assistant.error.missingConversation'))
/** The conversation a command names: by its id, or as the subject of the Properties panel. */
const chatOf = (input: unknown): string => {
  const value = input as { id?: unknown; subject?: { item?: { id?: unknown } } } | null | undefined, id = value?.id ?? value?.subject?.item?.id
  return typeof id === 'string' ? id : ''
}

/**
 * Every command of `ui.commands` that runs in the backend. `runs` answer the bare value; `reversible` answer a receipt with
 * an undo, so they and the `beside` handlers (revisions, undo, texts) are registered as operations under their own names.
 */
export function assistantCommands({ runtime, accepted, submit }: Ports) {
  const changed = (id: string, operation: 'created' | 'changed' | 'cleared' | 'deleted' | 'restored') => backendApi().rpc.emit('conversations.edited', { id, operation })
  const existing = async (id: string, owner: Owner): Promise<AiChatThread> => { const thread = await readChat(REALM_ROOT, id, owner); if (!thread) throw missing(); return thread }
  const settled = (id: string): boolean => { const session = runtime.coordinator.snapshot(id); return !session || ['IDLE', 'INTERRUPTED', 'FAILED'].includes(session.state) }
  // A turn that failed before any tool beyond catalog discovery ran changed nothing beyond its own history, so the caller sees a plain failure instead of an unknown outcome.
  // One the budget refused still waits and runs after Continue: whoever sent it must not take it for never sent.
  const untouched = async (id: string, turnId: string, owner?: Owner): Promise<boolean> => {
    if (runtime.coordinator.snapshot(id)?.queue.some(turn => turn.id === turnId)) return false
    const thread = (await runtime.coordinator.load(id, owner).catch(() => null))?.thread ?? await readChat(REALM_ROOT, id, owner).catch(() => null)
    const messages = thread?.messages ?? [], start = messages.findIndex(item => item.id === turnId)
    return Boolean(thread) && (start < 0 || !messages.slice(start + 1).some(item => touchesEffects(item, messages)))
  }
  const message = z.object({ id: z.string().trim().min(1).max(256), text: z.string().trim().min(1).max(500000) }).strict()

  const change = async (id: string, patch: Partial<ChatProperties>, owner: Owner): Promise<{ value: AiChatThread; undo: { snapshot: unknown; expectedRevision: string; affectedEntities: string[] } }> => {
    const before = await chatProperties(REALM_ROOT, id, owner)
    if (!before) throw missing()
    if (patch.model !== undefined && before.reasoningEffort && !supportedEfforts(patch.model, (await readConfig(REALM_ROOT, owner)).connections).includes(before.reasoningEffort)) patch = { ...patch, reasoningEffort: null }
    await updateChatProperties(REALM_ROOT, id, patch, owner)
    const after = await chatProperties(REALM_ROOT, id, owner), value = await existing(id, owner)
    changed(id, 'changed')
    const kept = Object.fromEntries((Object.keys(before) as Array<keyof ChatProperties>).filter(key => JSON.stringify(before[key]) !== JSON.stringify(after?.[key])).map(key => [key, before[key]]))
    return { value, undo: { snapshot: { id, before: kept }, expectedRevision: digest(after), affectedEntities: [id] } }
  }
  // Conversations that run keep their properties until they finish, as in the Properties panel.
  const idleChange = (id: string, patch: Partial<ChatProperties>, owner: Owner) => {
    if (!settled(id)) throw refused('CONVERSATION_BUSY', t('assistant.error.waitEdit'))
    return change(id, patch, owner)
  }
  // Undo rewrites the exact bytes of a bounded conversation without attachments (threads.ts restoreChat).
  const removal = (operation: 'cleared' | 'deleted'): Operation => async ({ input }, owner) => {
    const { id } = parse(chat, input)
    await existing(id, owner)
    const snapshot = runtime.coordinator.snapshot(id) ? null : await captureChat(REALM_ROOT, id, owner)
    // Asked last, or a turn that starts during the reads above would be stopped and removed.
    if (!settled(id)) throw refused('CONVERSATION_BUSY', t('assistant.error.stopClear'))
    await runtime.coordinator.remove(id, owner)
    await (operation === 'deleted' ? deleteChat : clearChat)(REALM_ROOT, id, owner)
    changed(id, operation)
    return { value: null, ...(snapshot ? { undo: { snapshot, expectedRevision: await chatRevision(REALM_ROOT, id, owner), affectedEntities: [id] } } : {}) }
  }

  const configuration = (method: string): Run => (input, owner) => configurationHandlers(REALM_ROOT, owner)[method](input ?? {})
  const domain = (method: keyof ReturnType<typeof configurationDomainHandlers>): Run => (input, owner) => configurationDomainHandlers(REALM_ROOT, owner)[method](input ?? {})
  const patchSettings: Run = async (input, owner) => {
    const value = parse(z.object({ expectedRevision: z.number().int().nonnegative(), patch: settingsPatchSchema }).strict(), input)
    try { await saveSettings(REALM_ROOT, value.patch, value.expectedRevision, owner) }
    catch (error) {
      if ((error as { code?: string }).code !== 'REVISION_CONFLICT') throw error
      throw Object.assign(refused('REVISION_CONFLICT', 'Assistant settings changed; reload before patching'), { currentRevision: (error as { currentRevision?: number }).currentRevision })
    }
    return readSettingsDocument(REALM_ROOT, owner)
  }

  // A command writes only to a conversation of the app: a Telegram or WhatsApp chat would send the answer to other people.
  const local = async (read: Promise<AiChatThread | null>): Promise<void> => {
    const thread = await read.catch((error: unknown) => { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { outcome: 'not-applied' }) })
    if (!thread) throw missing()
    if (thread.source) throw refused('REMOTE_CONVERSATION', t('assistant.error.remoteMessage'))
  }
  const addressed = (id: string, owner: Owner): Promise<void> => local(accepted(() => readChat(REALM_ROOT, id, owner), true))

  // A turn waits for its own end, beside the bound of ordinary requests.
  const turns: Record<string, Run> = {
    sessionSubmitCommand: async (input, owner, context) => {
      // `approval:` names the turn an approved plan starts (engine/service.ts); a caller cannot take that name.
      const value = parse(z.object({ id: z.string().min(1).max(512).refine(id => !id.startsWith('approval:'), 'This turn id is reserved'), conversationId: z.string().min(1).max(256), text: z.string().min(1).max(500000) }).strict(), input)
      await addressed(value.conversationId, owner)
      await submit(value, context, owner)
      return runtime.coordinator.waitForTurn(value.conversationId, value.id, context.cancellation)
    },
    // Owned by this backend, not by a window: the execution id is the turn id, so a reload neither cancels nor repeats the turn.
    sendMessageCommand: async (input, owner, context) => {
      const { id, text } = parse(message, input), turnId = context.execution.id
      await addressed(id, owner)
      if (context.cancellation.aborted) throw refused('CANCELLED', 'The message was cancelled before it was sent')
      // A cancelled operation's own API refuses every further call, so after a cancel the history is read through the backend's API.
      const failed = async (error: unknown): Promise<never> => { throw await untouched(id, turnId, context.cancellation.aborted ? undefined : owner) && error && typeof error === 'object' ? Object.assign(error, { outcome: 'not-applied' }) : error }
      const session = await submit({ id: turnId, conversationId: id, text, targetFallback: 'sole-window' }, context, owner).then(() => runtime.coordinator.waitForTurn(id, turnId, context.cancellation)).catch(failed)
      if (session.error || session.state === 'FAILED' || session.state === 'INTERRUPTED') await failed(new Error(session.error ?? 'Conversation did not complete'))
      return session.thread ?? await readChat(REALM_ROOT, id, owner)
    }
  }

  const runs: Record<string, Run> = {
    sessionSnapshotCommand: (input, owner) => runtime.coordinator.load(parse(conversation, input).conversationId, owner),
    sessionStopCommand: async (input, owner) => { await runtime.coordinator.stop(parse(conversation, input).conversationId, owner); return null },
    sessionResumeCommand: async (input, owner, context) => { const id = parse(conversation, input).conversationId; await local(readChat(REALM_ROOT, id, owner)); await runtime.coordinator.resume(id, owner); await runtime.coordinator.waitForTurn(id, undefined, context.cancellation); return null },
    sessionQueueCommand: async (input, owner, context) => {
      const value = parse(conversation.extend({ turnId: z.string().min(1).max(256), patch: z.object({ text: z.string().max(500000).optional(), editing: z.boolean().optional(), index: z.number().int().nonnegative().optional(), remove: z.boolean().optional() }).strict() }).strict(), input)
      await local(readChat(REALM_ROOT, value.conversationId, owner))
      await runtime.coordinator.edit(value.conversationId, value.turnId, value.patch, owner)
      if (!value.patch.remove && !runtime.coordinator.snapshot(value.conversationId)?.queue.find(turn => turn.id === value.turnId)?.editing) await runtime.coordinator.waitForTurn(value.conversationId, value.turnId, context.cancellation)
      return null
    },
    sessionSteerCommand: async (input, owner, context) => { const value = parse(conversation.extend({ turnId: z.string().min(1).max(256) }).strict(), input); await local(readChat(REALM_ROOT, value.conversationId, owner)); await runtime.coordinator.steer(value.conversationId, value.turnId, owner); await runtime.coordinator.waitForTurn(value.conversationId, value.turnId, context.cancellation); return null },
    sessionCompactCommand: (input, owner) => runtime.compact(parse(conversation, input).conversationId, owner),
    sessionPlanCommand: async (input, owner) => { await runtime.coordinator.change(parse(conversation, input).conversationId, async thread => { thread.mode = 'plan'; if (thread.plan) thread.plan.status = 'changes'; return {} }, owner); return null },
    // Reports the state the conversation really has instead of assuming that the stop landed.
    stopChatCommand: async (input, owner) => {
      const { id } = parse(chat, input)
      await existing(id, owner)
      await runtime.coordinator.stop(id, owner)
      const session = runtime.coordinator.snapshot(id)
      return { id, stopped: !session || session.paused || settled(id) }
    },
    // One question without tools, history or a saved conversation.
    askCommand: async (input, owner, context) => {
      const { question } = parse(z.object({ question: z.string().trim().min(1).max(500000) }).strict(), input)
      // Held like every model call, but with the reason alone: no message is kept here that could go on later.
      const held = await budgetHold(chatStore(owner))
      if (held) throw refused('BUDGET_PAUSED', held)
      const config = await readConfig(REALM_ROOT, owner), chosen = route({ text: question }, config.routing), controller = new AbortController()
      context.cancellation.addEventListener('abort', () => controller.abort(), { once: true })
      const answer = await runDetailed(REALM_ROOT, { requestId: crypto.randomUUID(), provider: chosen.provider, ...(chosen.connectionId ? { connectionId: chosen.connectionId } : {}), model: chosen.model, messages: [{ role: 'system', content: config.instructions }, { role: 'user', content: question }], maxTokens: 4096 }, controller, owner)
      return answer.text || '(no response)'
    },
    providersReloadCommand: async (_input, owner) => ({ providers: (await readConfig(REALM_ROOT, owner)).providers }),

    listChatsCommand: async (_input, owner) => ({ chats: await listChats(REALM_ROOT, false, owner) }),
    readChatCommand: async (input, owner) => ({ thread: await readChat(REALM_ROOT, parse(chat, input).id, owner) }),
    createChatCommand: async (input, owner) => {
      const { title } = parse(z.object({ title: z.string().trim().min(1).max(10000) }).strict(), input), now = Date.now()
      // As a new chat in the interface: the model and personality the Chat settings name, and no chat while they cannot be read.
      const settings = await effectiveSettings(REALM_ROOT, owner).then(value => { defaultProfileOf(value); return value }).catch((error: unknown) => { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { outcome: 'not-applied' }) })
      const profileId = settings.defaultProfileId.trim(), model = settings.defaultModel ? parseModelValue(settings.defaultModel, await listConnections(REALM_ROOT, owner)) : null
      const thread: AiChatThread = { id: `chat-${crypto.randomUUID()}`, title, titleOrigin: 'manual', createdAt: now, updatedAt: now, model, ...(profileId ? { profileId } : {}), messages: [] }
      await saveChat(REALM_ROOT, thread, owner)
      changed(thread.id, 'created')
      return existing(thread.id, owner)
    },

    configurationReadCommand: (_input, owner) => readSettingsDocument(REALM_ROOT, owner),
    configurationPatchCommand: patchSettings,
    configurationStatusCommand: configuration('configuration.status'),
    configurationNoteCommand: configuration('configuration.note'),
    configurationNoteSetCommand: configuration('configuration.note.set'),
    configurationLinkCommand: configuration('configuration.link'),
    configurationConversationCommand: configuration('configuration.conversation'),
    configurationConversationSetCommand: configuration('configuration.conversation.set'),
    configurationProjectCommand: configuration('configuration.project'),
    configurationProjectSetCommand: configuration('configuration.project.set'),
    configurationProfilesCommand: domain('configuration.profiles'),
    configurationProfileCommand: domain('configuration.profile'),
    configurationProfileSaveCommand: domain('configuration.profile.save'),
    configurationProfileDeleteCommand: domain('configuration.profile.delete'),
    configurationCommandsCommand: domain('configuration.commands'),
    configurationCommandsSetCommand: domain('configuration.commands.set'),
    configurationChannelsCommand: domain('configuration.channels'),
    configurationChannelsSetCommand: domain('configuration.channels.set'),
    configurationRulesCommand: domain('configuration.rules'),
    configurationRuleSetCommand: domain('configuration.rule.set')
  }

  const reversible: Record<string, Operation> = {
    renameChatCommand: async ({ input }, owner) => { const value = parse(chat.extend({ title: z.string() }).strict(), input); return { ...await change(value.id, { title: value.title }, owner), value: null } },
    setChatPinnedCommand: async ({ input }, owner) => { const value = parse(chat.extend({ pinned: z.boolean() }).strict(), input); return { ...await change(value.id, { pinned: value.pinned }, owner), value: null } },
    updateChatCommand: async ({ input }, owner) => { const value = parse(chat.extend({ patch: properties }).strict(), input); return idleChange(value.id, value.patch, owner) },
    updatePropertiesCommand: async ({ input }, owner) => {
      const value = parse(z.object({ subject, values: properties }).strict(), input)
      if (value.subject.pluginId !== PLUGIN_ID) throw refused('INVALID_INPUT', t('assistant.error.wrongPropertyOwner'))
      return idleChange(value.subject.item.id, value.values, owner)
    },
    clearChatCommand: removal('cleared'),
    deleteChatCommand: removal('deleted')
  }

  // A revision answers null for what is not there, so Valley can compare it like any other.
  const revision = (read: (input: Record<string, unknown>, owner: Owner) => Promise<unknown>): Operation => async ({ input }, owner) => await read((input ?? {}) as Record<string, unknown>, owner) ?? null
  // These reads refuse a target that does not exist, and the write that follows compares the revision itself.
  const revisionOf = (method: string, ...keys: string[]) => revision((input, owner) => configurationHandlers(REALM_ROOT, owner)[method](Object.fromEntries(keys.filter(key => input[key] !== undefined).map(key => [key, input[key]]))).then(value => (value as { revision: number }).revision, () => null))
  const session = (read: (value: NonNullable<Awaited<ReturnType<AssistantRuntime['coordinator']['load']>>>) => unknown) => revision(async (input, owner) => { const value = await runtime.coordinator.load(String(input.conversationId), owner); return value && digest(read(value)) })
  const beside: Record<string, Operation> = {
    sendMessageReconcile: async ({ input, execution }, owner) => {
      const { id } = parse(message, input), turnId = String(execution?.id ?? '')
      const store = runtime.store.as(owner), row = await store.exists(id) ? (await store.log(id)).turns.get(turnId) : undefined
      if (!row || row.state === 'REMOVED') return { outcome: 'not-applied' }
      const current = await runtime.coordinator.load(id, owner)
      if (row.state === 'COMPLETED') return { outcome: 'applied', value: current?.thread ?? await readChat(REALM_ROOT, id, owner) }
      const stopped = row.state === 'ACTIVE' && current?.currentTurn?.id === turnId && ['FAILED', 'INTERRUPTED'].includes(current.state)
      return { outcome: stopped && await untouched(id, turnId, owner) ? 'not-applied' : 'pending' }
    },
    askText: async ({ value }) => String(value ?? ''),
    providersReloadText: async ({ value }) => t('assistant.providers.reloaded', { count: ((value as { providers?: Array<{ configured?: boolean }> } | null)?.providers ?? []).filter(provider => provider.configured).length }),
    chatRevision: async ({ input }, owner) => chatRevision(REALM_ROOT, chatOf(input), owner),
    chatUndo: async ({ snapshot, execution }, owner) => { await restoreChat(REALM_ROOT, snapshot, execution?.expectedRevision, owner); changed(chatOf(snapshot), 'restored'); return null },
    chatPropertiesRevision: revision(async (input, owner) => { const value = await chatProperties(REALM_ROOT, chatOf(input), owner); return value && digest(value) }),
    chatPropertiesUndo: async ({ snapshot, execution }, owner) => {
      const { id, before } = parse(propertiesUndo, snapshot)
      if (!settled(id)) throw refused('CONVERSATION_BUSY', t('assistant.error.waitEdit'))
      await updateChatProperties(REALM_ROOT, id, before, owner, current => digest(current) === execution?.expectedRevision)
      changed(id, 'restored')
      return null
    },
    sessionQueueRevision: session(value => value.queue.map(turn => [turn.id, turn.text, turn.editing])),
    sessionPlanRevision: session(value => [value.thread?.mode ?? null, value.thread?.plan?.id ?? null, value.thread?.plan?.revision ?? null, value.thread?.plan?.status ?? null]),
    configurationSettingsRevision: revision(async (_input, owner) => (await readSettingsDocument(REALM_ROOT, owner)).revision),
    configurationNoteRevision: revisionOf('configuration.note', 'scope', 'id', 'noteId'),
    configurationConversationRevision: revisionOf('configuration.conversation', 'id'),
    configurationProjectRevision: revisionOf('configuration.project', 'id'),
    configurationProfileRevision: revision((input, owner) => profileRevision(REALM_ROOT, String((input.personality as { id?: unknown } | undefined)?.id ?? input.id), owner)),
    configurationCommandsRevision: revision(async (_input, owner) => digest((await configurationDomainHandlers(REALM_ROOT, owner)['configuration.commands']({}) as { configurationRevisions: unknown }).configurationRevisions)),
    configurationChannelsRevision: revision(async (_input, owner) => digest((await configurationDomainHandlers(REALM_ROOT, owner)['configuration.channels']({}) as { configurationRevisions: unknown }).configurationRevisions)),
    configurationRuleRevision: revision((input, owner) => ruleRevision(REALM_ROOT, String(input.name), owner))
  }

  const guarded = (handler: Run): Run => (input, _owner, context) => accepted(async () => { context.cancellation.throwIfAborted(); return handler(input, context.api, context) })
  const operations = Object.fromEntries(Object.entries({ ...reversible, ...beside }).map(([name, handler]) => [name, (raw: unknown, context: PluginBackendOperationContext) => accepted(async () => { context.cancellation.throwIfAborted(); return handler((raw ?? {}) as Envelope, context.api, context) })]))
  const handlers = Object.fromEntries([
    ...Object.entries(turns).map(([name, handler]) => [name, (input: unknown, context: PluginBackendCommandContext) => handler(input, context.api, context).then(transportValue)]),
    ...Object.entries(runs).map(([name, handler]) => [name, (input: unknown, context: PluginBackendCommandContext) => guarded(handler)(input, context.api, context)]),
    ...Object.keys(reversible).map(name => [name, async (input: unknown, context: PluginBackendCommandContext) => (await operations[name]({ input, execution: context.execution }, context) as { value: unknown }).value]),
    ...Object.keys(beside).map(name => [name, operations[name]])
  ]) as Record<string, (input: unknown, context: PluginBackendCommandContext) => Promise<unknown>>
  return { handlers, operations }
}
