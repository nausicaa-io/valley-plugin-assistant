import { createWorkflowAdapter } from './workflow'
import * as fs from './filesystem'
import { effectiveSettings, readSettingsDocument, saveSettings } from './configuration/settings'
import { AssistantRuntime } from './engine/service'
import { assistantCommands } from './commands'
import { bindCommandHandlers } from './commandHandlers'
import { configurationHandlers } from './configuration'
import { ensureScaffold, readConfig, readCommands } from './store'
import { listSkills, skillEntry, userSkillsNote } from './skills'
import { installedPlugins, updateFences } from './fences'
import { conversationMarkdown, exportFileName, transcriptMessages } from '../commands/transcript'
import { configurationPath, relativeAssistantNote } from './configuration/markdown'
import { rebuildChatSearch, readChat } from './threads'
import { z } from 'zod'
import { executeProjectCommand, stopProjectProcesses } from './projectExecution'
import { projectRequest, resumeProjectCleanup } from './projects'
import { activityRequest } from './activity'
import { importAttachment, importAttachmentFile, resumeAttachmentCleanup, discardAttachment } from './attachments'
import type { PluginBackendApi, PluginBackendOperationContext } from '@valley/plugin-sdk'
import { runReaderJob, READER_OPERATION } from './attachments/reader'
import { imageReading } from './attachments/imageReading'
import { aiDriver, chatThread } from './aiRpc'
import { channelsDriver } from './channelsRpc'
import { initBackend, backendApi, REALM_ROOT, t, closeBackend, drainBackgroundOperations } from './runtime'
import { releaseFileAccess } from './filesystem'
import { channelManager } from './channels/manager'
import { relayAiStream, cancelAllRuns } from './engine'
import { transportValue } from './transport'
import { admitTurn } from './engine/responsiveness'
import type { TurnSubmission } from '../contracts/execution'
import { arrived, held, type OutboundDelivery } from './channels/deliveryQueue'
import { conversationDeliveries } from './channels/deliveryRpc'
import { IncomingChanges } from './channels/incoming'
import { trajectoryHandlers } from './trajectory/store'
import { usageBudgetHandlers } from './usageBudgets'
import { channelStore } from './persistence/channelStore'
import { ASSISTANT_DATA } from './persistence/chatStore'
import { import21, LEDGER } from './persistence/import21'
import { QUESTION_LIMITS } from '../questions'
export function register(api: PluginBackendApi): () => Promise<void> {
  const workflow = createWorkflowAdapter(api)
  initBackend(api)
  const runtime = new AssistantRuntime(api)
  const deliveries = conversationDeliveries({ bus: runtime.channels, replies: runtime.replies, chat: id => readChat(REALM_ROOT, id), session: id => runtime.coordinator.load(id), emit: view => api.rpc.emit('delivery.changed', view) })
  const incoming = new IncomingChanges({ channels: () => channelStore(), coordinator: runtime.coordinator, send: input => runtime.channels.send(input), kind: async id => { const type = (await channelManager.list(REALM_ROOT)).find(channel => channel.id === id)?.type; return type === 'telegram' || type === 'whatsapp' ? type : undefined } })
  // The line about Valley follows the message: WhatsApp takes nothing before the message is on record, and no message waits for the line.
  channelManager.bindRuntime({ onConnected: id => runtime.channels.deliveries.connected(id), onInbound: (id, message) => runtime.inbound(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }).then(() => { void incoming.announce(id, message).catch(() => undefined) }), onChange: (id, event) => incoming.change(id, event), onQuestionPress: (id, message) => runtime.questionPress(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }).then(() => {}), onApprovalPress: (id, message) => runtime.approvals.press(id, { ...message, channelId: id, ts: message.receivedAt ?? Date.now() }), onLifecycle: async (id, event) => { if (event.type === 'receipt' && event.state) await runtime.channels.deliveries.providerReceipt(id, event.providerMessageId, event.state, event.error) }, onAction: async (_id, action, actor) => { if (action.kind === 'plan.approve') await runtime.approve(action.conversationId, action, `${actor.channelId}:${actor.chatRef}:${actor.senderId}`); else await runtime.refine(action) } })
  const offAi = api.ai.onStream(event => relayAiStream(api, event))
  let active = true
  let disposal: Promise<void> | undefined
  // Window and command reads share one bound; a user's turn has its own few slots on top, so a burst of reads can never refuse a message.
  const pending = new Map<Promise<unknown>, { turn: boolean; startedAt: number }>()
  // Keep-alive (GODS G6): while a messaging channel is enabled (Telegram long-poll, WhatsApp webhook) or a turn runs, the
  // host keeps this backend resident and starts it at launch; otherwise it starts on the first call and may sleep.
  let enabledChannels = 0
  let keptAlive: string | null | undefined
  const syncKeepAlive = (): void => {
    if (!active || typeof api.lifecycle?.keepAlive !== 'function') return
    const reason = enabledChannels ? 'Messaging channel on' : [...pending.values()].some(entry => entry.turn) ? 'Assistant turn running' : null
    if (reason === keptAlive) return
    keptAlive = reason
    void api.lifecycle.keepAlive(reason).catch(() => undefined)
  }
  const PENDING_LIMIT = 64, TURN_RESERVE = 8
  // A failed start names its step and reaches the user as one plain message (the host drops backend logs); every request then gets the same message.
  // What Assistant 2.x left is copied before anything here cleans up, seeds a note or lists a chat.
  let step = 'importing the chats of Assistant 2', holdChannels = false
  const ready = import21(api).then(ledger => {
    const failed = ledger?.failed ?? {}, notice: string[] = []
    if (Object.keys(failed).length) notice.push(t('assistant.backend.importIncomplete', { value: Object.keys(failed).length, file: `${ASSISTANT_DATA}/${LEDGER}` }))
    if (ledger?.kept?.length) notice.push(t('assistant.backend.importKept', { value: ledger.kept.join(', ') }))
    if (ledger?.limited) notice.push(t('assistant.backend.importLimits', { value: ledger.limited, file: `${ASSISTANT_DATA}/${LEDGER}` }))
    // Without the receipts of 2.x a message it answered already, delivered again, would be answered a second time.
    const held = 'inbound_receipts' in failed || LEDGER in failed ? t('assistant.backend.importChannelsHeld') : undefined
    channelManager.hold(held)
    if (held) notice.push(held)
    if (notice.length) api.rpc.emit('backendError', notice.join(' '))
    holdChannels = Boolean(held)
    step = 'resuming cleanup'
    return Promise.all([resumeAttachmentCleanup(), resumeProjectCleanup()])
  }).then(() => { step = 'indexing chats'; return rebuildChatSearch(REALM_ROOT) }).then(async () => {
    // A note that cannot be read is reported and refused where it is used (a turn, its settings page); the chats stay reachable.
    step = 'reading settings'
    await ensureScaffold(REALM_ROOT)
    await effectiveSettings(REALM_ROOT).catch(() => undefined)
  }).then(() => { step = 'restoring conversations'; return runtime.restore() })
    .catch(error => { throw Object.assign(new Error(t('assistant.backend.startupFailed', { step, value: error instanceof Error ? error.message : String(error) })), { code: 'ASSISTANT_NOT_STARTED', outcome: 'not-applied', retryable: false }) })
  void ready.catch(error => api.rpc.emit('backendError', error.message))
  const accepted = <T>(operation: () => Promise<T>, turn = false): Promise<T> => {
    if (!active) return Promise.reject(new Error('Assistant backend is closing'))
    const entries = [...pending.values()], turns = entries.filter(entry => entry.turn).length
    if (turn ? turns >= TURN_RESERVE : entries.length - turns >= PENDING_LIMIT) {
      const now = Date.now()
      return Promise.reject(Object.assign(new Error('Too many Assistant requests are pending'), { code: 'ASSISTANT_BUSY', outcome: 'not-applied', retryable: true,
        details: { pending: entries.length, turns, oldestAgeMs: entries.reduce((oldest, entry) => Math.max(oldest, now - entry.startedAt), 0) } }))
    }
    const task = ready.then(() => { if (backendApi() !== api) throw new Error('Assistant backend changed before request'); return operation() }).then(transportValue)
    pending.set(task, { turn, startedAt: Date.now() })
    syncKeepAlive()
    void task.then(() => { pending.delete(task); syncKeepAlive() }, () => { pending.delete(task); syncKeepAlive() })
    return task
  }
  const offChannelKeepAlive = channelManager.onEnabledChange(count => { enabledChannels = count; syncKeepAlive() })
  const startup = ready.then(() => { if (active && !holdChannels) return channelManager.ensureStarted(REALM_ROOT).then(() => { if (active) void runtime.approvals.start().catch(error => console.warn('[assistant] approvals stay in Valley', error instanceof Error ? error.message : String(error))); return channelManager.recoverInbound() }) }, () => undefined).catch((error) => { if (active) api.rpc.emit('backendError', String(error)) })
  // Channel logs keep only the latest line of each record and seven days of receipts; a failed pass is repeated at the next start.
  const compaction = ready.then(async () => { const store = channelStore(); for (const channelId of await store.channels()) if (active) await store.compact(channelId) }, () => undefined).catch(error => console.warn('[assistant] channel log compaction stopped', error instanceof Error ? error.message : String(error)))
  const sessionInput = z.object({ conversationId: z.string().min(1).max(256) })
  const admitSubmission = (input: TurnSubmission, context: PluginBackendOperationContext, owner: PluginBackendOperationContext['api']) => admitTurn(admission => accepted(async () => {
    admission.check()
    const target = await admission.step('binding the originating application window', () => context.api.agent.captureTarget())
    return runtime.submit({ ...input, ...(target ? { targetReference: target.reference } : {}) }, owner, admission)
  }, true), context.cancellation)
  // The commands Valley calls are exports of the entry (commandHandlers.ts); what beside them answers an undo, a revision
  // or a text is an operation of the same name, and the Workflow blocks run the commands from here.
  const commands = assistantCommands({ runtime, accepted, submit: admitSubmission })
  const offSessions = [
    bindCommandHandlers(commands.handlers),
    ...Object.entries(commands.operations).map(([name, handler]) => api.rpc.handleOperation(name, handler)),
    ...Object.entries(commands.handlers).map(([name, handler]) => workflow.local(name, (input, context) => handler(input, { ...context, execution: { id: context.id, correlationId: context.id } }))),
    workflow.local('workflow.telegram.send', (input, context) => accepted(async () => {
      const value = z.object({ conversationId: z.string().min(1).max(256), text: z.string().trim().min(1).max(500000) }).strict().parse(input)
      context.cancellation.throwIfAborted()
      const thread = await readChat(REALM_ROOT, value.conversationId, context.api)
      if (thread?.source !== 'telegram') throw Object.assign(new Error('Choose an existing Telegram conversation'), { code: 'PROVIDER_INVALID_INPUT', fatal: true, transient: false, retryable: false })
      const id = context.id, deliveryId = `manual:${value.conversationId}:${id}`
      try { await runtime.sendAsChannel({ ...value, id }, context.api) }
      catch (error) {
        const delivery = thread.channelId ? await channelStore(context.api).get<OutboundDelivery>(thread.channelId, 'delivery', deliveryId) : null
        const unknown = delivery?.state === 'UNKNOWN' || delivery?.state === 'DISPATCHING'
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: 'CHANNEL_DELIVERY_FAILED', fatal: true, transient: false, retryable: false, ...(unknown ? { outcome: 'unknown', outcomeUnknown: true } : {}) })
      }
      const delivery = thread.channelId ? await channelStore(context.api).get<OutboundDelivery>(thread.channelId, 'delivery', deliveryId) : null
      // A waiting message goes out by itself: the block cannot report a receipt, and running it again would send a second one.
      if (!delivery || !arrived(delivery) || !delivery.providerMessageIds.length) throw Object.assign(new Error(held(delivery) ? 'The message waits for Telegram and is sent by itself; there is no provider receipt yet' : 'Telegram has no confirmed provider receipt'), { code: 'CHANNEL_OUTCOME_UNKNOWN', outcome: 'unknown', outcomeUnknown: true, fatal: true, transient: false, retryable: false })
      return { deliveryId: delivery.id, conversationId: value.conversationId, state: delivery.state, providerMessageIds: delivery.providerMessageIds }
    })),
    ...Object.entries(configurationHandlers(REALM_ROOT)).map(([method, handler]) => api.rpc.handle(method, input => accepted(() => handler(input)))),
    api.rpc.handle('session.channelSend', input => accepted(async () => runtime.sendAsChannel({ ...sessionInput.extend({ id: z.string().uuid(), text: z.string().trim().min(1).max(500000) }).strict().parse(input), again: true }, api))),
    // The state of a conversation's messages in Telegram or WhatsApp, and "Send again" at one that did not arrive.
    api.rpc.handle('delivery.list', input => accepted(() => deliveries.list(sessionInput.strict().parse(input).conversationId))),
    api.rpc.handle('delivery.resend', input => accepted(() => { const value = sessionInput.extend({ id: z.string().min(1).max(1024) }).strict().parse(input); return deliveries.resend(value.conversationId, value.id) })),
    api.rpc.handle('session.snapshot', input => accepted(async () => runtime.coordinator.load(sessionInput.parse(input).conversationId))),
    workflow.operation('session.submit', async (input, context) => { const value = z.object({ id: z.string().min(1).max(512), conversationId: z.string().min(1).max(256), text: z.string().max(500000), questionId: z.string().uuid().optional(), answerOption: z.number().int().min(0).max(QUESTION_LIMITS.options.max - 1).optional(), thread: chatThread.optional(), attachments: z.array(z.object({ id: z.string().uuid(), path: z.string().min(1).max(4096), fileName: z.string().min(1).max(256), kind: z.enum(['image', 'pdf', 'audio', 'file']), mime: z.string().max(128).optional() }).strict()).max(32).optional() }).strict().parse(input); return admitSubmission({ ...value, place: 'valley' }, context, api) }),
    api.rpc.handle('session.stop', input => accepted(() => runtime.coordinator.stop(sessionInput.parse(input).conversationId, api))),
    // Compaction: run one now (it queues behind a running turn), and the conversation's compactions for its marker rows.
    api.rpc.handle('session.compact', input => accepted(() => { const value = sessionInput.extend({ focus: z.string().max(500).optional() }).parse(input); return runtime.compact(value.conversationId, api, value.focus) }, true)),
    api.rpc.handle('session.compactions', input => accepted(async () => { const id = sessionInput.parse(input).conversationId; return await runtime.store.exists(id) ? (await runtime.store.log(id)).compaction.records : [] })),
    api.rpc.handle('session.resume', input => accepted(() => runtime.coordinator.resume(sessionInput.parse(input).conversationId, api))),
    api.rpc.handle('session.queue', input => accepted(async () => { const value = sessionInput.extend({ turnId: z.string(), patch: z.object({ text: z.string().optional(), editing: z.boolean().optional(), index: z.number().int().nonnegative().optional(), remove: z.boolean().optional() }) }).strict().parse(input); await runtime.coordinator.edit(value.conversationId, value.turnId, value.patch, api) })),
    api.rpc.handle('session.steer', input => accepted(async () => { const value = sessionInput.extend({ turnId: z.string() }).strict().parse(input); await runtime.coordinator.steer(value.conversationId, value.turnId, api) })),
    api.rpc.handle('session.mode', input => accepted(async () => { const value = sessionInput.extend({ mode: z.literal('plan') }).strict().parse(input); await runtime.coordinator.change(value.conversationId, async thread => { thread.mode = 'plan'; if (thread.plan) thread.plan.status = 'changes'; return {} }, api) })),
    // The slash menu of a chat (its skills follow the chat's model and project) and Settings → Assistant → Skills.
    api.rpc.handle('commands.menu', input => accepted(async () => {
      const value = z.object({ projectId: z.string().max(256).optional(), model: z.object({ provider: z.string(), model: z.string(), connectionId: z.string().optional() }).nullable().optional() }).strict().parse(input ?? {})
      const config = await readConfig(REALM_ROOT, api)
      const skills = await runtime.conversationSkills({ id: 'menu', title: '', createdAt: 0, updatedAt: 0, messages: [], model: value.model ?? null, ...(value.projectId ? { projectId: value.projectId } : {}) }, config, api)
      return { skills: skills.user.map(skillEntry), custom: await readCommands(REALM_ROOT, api) }
    })),
    api.rpc.handle('skills.list', () => accepted(async () => {
      const settings = await effectiveSettings(REALM_ROOT, api), { skills, issues } = await listSkills(REALM_ROOT, settings.disabledSkills, api)
      return { folder: userSkillsNote, commandsFolder: relativeAssistantNote('commands'), skills: skills.map(skill => ({ ...skillEntry(skill), enabled: skill.enabled, requires: skill.requires, userInvocable: skill.userInvocable, modelInvocable: skill.modelInvocable, ...(skill.folder ? { folder: skill.folder } : {}), ...(skill.shadows ? { shadows: true } : {}) })), issues }
    })),
    api.rpc.handle('skills.setEnabled', input => accepted(async () => {
      const value = z.object({ name: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64), enabled: z.boolean() }).strict().parse(input)
      const document = await readSettingsDocument(REALM_ROOT, api), { skills } = await listSkills(REALM_ROOT, (await effectiveSettings(REALM_ROOT, api)).disabledSkills, api)
      // Written as the page shows it, so a list that could not be read turns no other skill on.
      const disabled = new Set([...document.values.disabledSkills, ...skills.filter(skill => !skill.enabled).map(skill => skill.name)])
      if (value.enabled) disabled.delete(value.name); else disabled.add(value.name)
      await saveSettings(REALM_ROOT, { disabledSkills: [...disabled].sort() }, document.revision, api)
      void channelManager.syncCommandMenus?.(REALM_ROOT).catch(() => undefined)
      return { enabled: value.enabled }
    })),
    // `/export`: the conversation as a Markdown note among the chat's attachments (its configured folder when one is set).
    api.rpc.handle('chat.export', input => accepted(async () => {
      const { conversationId } = sessionInput.strict().parse(input)
      const thread = await readChat(REALM_ROOT, conversationId, api)
      if (!thread || !transcriptMessages(thread.messages).length) throw Object.assign(new Error(t('assistant.command.reply.nothingToExport')), { code: 'NOTHING_TO_EXPORT', outcome: 'not-applied' })
      const text = conversationMarkdown(thread, { user: t('assistant.command.transcript.user'), assistant: t('assistant.command.transcript.assistant') })
      const attachment = await importAttachment({ bytes: new TextEncoder().encode(text), fileName: exportFileName(thread.title), kind: 'file', mime: 'text/markdown', chatId: conversationId }, api)
      return { path: attachment.path }
    })),
    api.rpc.handle('skills.folder', input => accepted(async () => {
      const { kind } = z.object({ kind: z.enum(['skills', 'commands']) }).strict().parse(input)
      await fs.mkdir(configurationPath(REALM_ROOT, kind), { recursive: true }, api)
      return { path: relativeAssistantNote(kind) }
    })),
    // The UI reports the code-block fences of the installed plugins (`api.markdown.listCodeBlocks()`); channel turns read the cache.
    api.rpc.handle('fences.update', input => accepted(async () => updateFences(REALM_ROOT, input, api, await installedPlugins(api)))),
    api.rpc.handle('plan.approve', input => accepted(async () => { const value = sessionInput.extend({ planId: z.string().uuid(), revision: z.number().int().positive(), artifactHash: z.string().length(64), instructionSnapshotId: z.string().length(64) }).strict().parse(input); await runtime.approve(value.conversationId, value, 'local-user', api) }))
  ]
  const uploads = new Map<string, { metadata: { fileName: string; mime?: string; kind: 'image' | 'pdf' | 'audio' | 'file'; folder?: string; chatId?: string }; bytes: number; spool: string; createdAt: number }>()
  const uploadSchema = z.object({ fileName: z.string().min(1).max(256), mime: z.string().max(128).optional(), kind: z.enum(['image', 'pdf', 'audio', 'file']), folder: z.string().max(4096).optional(), chatId: z.string().min(1).max(256).optional() }).strict()
  const offAttachments = [
    api.rpc.handle('attachments.imageReading', () => accepted(() => imageReading())),
    api.rpc.handle('attachments.discard', input => accepted(async () => {
      const { id, chatId } = z.object({ id: z.string().uuid(), chatId: z.string().min(1).max(256).optional() }).strict().parse(input); await discardAttachment(id, chatId, api) })),
    api.rpc.handle('attachments.begin', input => accepted(async () => {
      const metadata = uploadSchema.parse(input)
      for (const [id, upload] of uploads) if (Date.now() - upload.createdAt > 600000) uploads.delete(id)
      if (uploads.size >= 4) throw new Error('Too many attachment uploads')
      const id = crypto.randomUUID()
      const spool = `${REALM_ROOT}/${ASSISTANT_DATA}/cache/uploads/${id}.part`
      await fs.mkdir(spool.slice(0, spool.lastIndexOf('/')), { recursive: true }, api)
      uploads.set(id, { metadata, bytes: 0, spool, createdAt: Date.now() })
      return id
    })),
    api.rpc.handle('attachments.chunk', input => accepted(async () => {
      const { id, offset, base64 } = z.object({ id: z.string().uuid(), offset: z.number().int().nonnegative(), base64: z.string().max(1400000) }).strict().parse(input)
      const upload = uploads.get(id)
      if (!upload || upload.bytes !== offset) throw new Error('Attachment upload is unavailable or out of order')
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0))
      if (upload.bytes + bytes.length > (await effectiveSettings(REALM_ROOT, api)).importMaxBytes) throw new Error('Attachment exceeds the configured import limit')
      await api.storage.writeBytes(await fs.storageLocation(upload.spool, 'write', api), base64, offset > 0)
      upload.bytes += bytes.length
    })),
    api.rpc.handle('attachments.finish', input => accepted(async () => {
      const { id, bytes: length } = z.object({ id: z.string().uuid(), bytes: z.number().int().nonnegative() }).strict().parse(input)
      const upload = uploads.get(id)
      if (!upload || upload.bytes !== length) throw new Error('Attachment upload is incomplete')
      const file = await api.storage.exportFile(await fs.storageLocation(upload.spool, 'write', api))
      try {
        const attachment = await importAttachmentFile({ ...upload.metadata, fileHandle: file.handle }, api)
        uploads.delete(id)
        await fs.rm(upload.spool, { force: true }, api)
        return attachment
      } finally { await api.files.release([file.handle]) }
    })),
    api.rpc.handle('attachments.abort', input => accepted(async () => {
      const { id } = z.object({ id: z.string().uuid() }).strict().parse(input); const upload = uploads.get(id); uploads.delete(id); if (upload) await fs.rm(upload.spool, { force: true }, api) }))
  ]
  const offActivity = api.rpc.handle('activity.request', input => accepted(async () => {
    const { method, payload } = z.object({ method: z.enum(['append', 'output', 'readOutput', 'list']), payload: z.unknown() }).strict().parse(input)
    return activityRequest(method, payload)
  }))
  const offProjectOperations = [
    workflow.operation('project.file', (input, context) => accepted(() => projectRequest('file', input, context.api, context.id))),
    workflow.operation('project.command', (input, context) => accepted(() => executeProjectCommand(input, context)))
  ]
  const offProjects = api.rpc.handle('projects.request', input => accepted(async () => {
    const { method, payload } = z.object({ method: z.enum(['list', 'create', 'context', 'execution', 'update', 'addFolder', 'removeFolder', 'delete', 'file']), payload: z.unknown().optional() }).strict().parse(input)
    const result = await projectRequest(method, payload)
    if (['create', 'update', 'addFolder', 'removeFolder', 'delete'].includes(method)) api.rpc.emit('projects.changed', { method, id: (payload as { id?: string } | undefined)?.id })
    return result
  }))
  // Reader calls get the 500 ms call budget of an operation; a caller outside one runs its reader work here (attachments/reader.ts).
  const offReader = workflow.operation(READER_OPERATION, (input, context) => runReaderJob(input, context))
  const offTrajectory = Object.entries(trajectoryHandlers(async id => (await readChat(REALM_ROOT, id))?.messages ?? [])).map(([method, handler]) => api.rpc.handle(method, input => accepted(() => handler(input))))
  const offUsageBudgets = Object.entries(usageBudgetHandlers(REALM_ROOT, api)).map(([method, handler]) => api.rpc.handle(method, input => accepted(() => handler(input))))
  const disposers = Object.entries({ ai: aiDriver, channels: channelsDriver }).flatMap(([namespace, methods]) => Object.entries(methods).map(([name, method]) => {
    return api.rpc.handle(`${namespace}.${name}`, (input) => accepted(async () => {
    const parsed = method.schema.safeParse(input)
    if (!parsed.success) throw new Error(t('assistant.backend.invalidRequest'))
    const payload = parsed.data
    if (namespace === 'ai' && ['deleteChat', 'clearChat'].includes(name)) await runtime.coordinator.remove((payload as { id: string }).id)
    return method.run(REALM_ROOT, payload)
    }))
  }))
  return () => {
    if (disposal) return disposal
    active = false
    workflow.dispose()
    offSessions.forEach(dispose => dispose())
    deliveries.dispose(); runtime.channels.deliveries.close()
    const sessions = runtime.close()
    closeBackend(api)
    offProjectOperations.forEach(dispose => dispose())
    offTrajectory.forEach(dispose => dispose())
    offUsageBudgets.forEach(dispose => dispose())
    const processes = stopProjectProcesses()
    offAttachments.forEach(dispose => dispose()); uploads.clear(); offAi(); offProjects(); offActivity(); offReader(); disposers.forEach(dispose => dispose())
    const runs = cancelAllRuns()
    offChannelKeepAlive()
    const channels = Promise.allSettled([channelManager.stopAll()])
    return disposal = (async () => {
      await sessions
      await processes
      await startup
      await compaction
      const channelResult = await channels
      while (pending.size) await Promise.allSettled([...pending.keys()])
      await runs
      await cancelAllRuns()
      await drainBackgroundOperations(api)
      await releaseFileAccess(api)
      if (channelResult[0].status === 'rejected') throw channelResult[0].reason
    })()
  }
}
