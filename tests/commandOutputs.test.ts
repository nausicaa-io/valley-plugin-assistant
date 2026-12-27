// Valley refuses a command's whole answer when it holds one field its output schema does not declare. Each answer here has
// every field of its type set, also the optional ones: `Full` makes the type check fail when a type gets a field this file
// does not have, and the schema then has to declare it.
import Ajv from 'ajv'
import { describe, expect, it } from 'vitest'
import type { z } from 'zod'
import type { GuardOverrides } from '@valley/plugin-sdk/guard/types'
import config from '../config.json'
import type { channelManager } from '../src/backend/channels/manager'
import type { ConfigurationDraft, ConfigurationStatus } from '../src/backend/configuration'
import type { channelSchema } from '../src/backend/configuration/channels'
import type { conversationSettingsSchema } from '../src/backend/configuration/schemas'
import type { SettingsDocument } from '../src/backend/configuration/settings'
import type { AssistantRuntime } from '../src/backend/engine/service'
import type { readCommandsSnapshot, readRules } from '../src/backend/store'
import type { listChats } from '../src/backend/threads'
import type { DeliveryReceipt } from '../src/contracts/channel'
import { sessionStates, type QueuedTurn, type SessionSnapshot } from '../src/contracts/execution'
import type { AiChatThread, AiMessage, AiModelRef, AiPersonality, AiProviderStatus, CustomCommand, InboundAttachment, RoutingConfig } from '../src/types'
import { commandContracts } from './commandContracts'

type Full<T> = T extends readonly (infer Item)[] ? [Full<Item>, ...Full<Item>[]]
  : T extends object ? string extends keyof T ? { [key: string]: Full<T[keyof T]> } : { [Key in keyof T]-?: Full<Exclude<T[Key], null | undefined>> }
  : T
type Answer<T extends (...args: never[]) => unknown> = Awaited<ReturnType<T>>

const model: Full<AiModelRef> = { provider: 'fixture', model: 'fixture-model', connectionId: 'greenhouse' }
const command: Full<CustomCommand> = { name: 'water', description: 'Water a bed', argument: '<bed>', prompt: 'Water the bed.' }
const routing: Full<RoutingConfig> = { auto: true, default: model, fast: model, rules: [{ ...model, label: 'Plans', match: ['plan'], kind: 'plan', minComplexity: 3 }] }
const attachment: Full<InboundAttachment> = {
  id: 'a1', kind: 'image', path: 'garden/bed.png', fileName: 'bed.png', mime: 'image/png',
  metadata: { media: 'image', providerFileId: 'f1', providerUniqueId: 'u1', bytes: 10, width: 2, height: 2, duration: 1, animated: false, video: false, emoji: '🌿', stickerSet: 'moss', thumbnailFileId: 't1', interpretation: 'complete' }
}
const option = { label: 'North', description: 'The north bed' }
const message: Full<AiMessage> = {
  id: 'm1', role: 'assistant', content: 'Watered.', displayContent: 'Watered.', ts: 1, name: 'files_read', toolCallId: 'k1', toolCalls: [{ id: 'k1', name: 'files_read', arguments: { path: 'garden/bed.md' } }],
  channelDeliveryId: 'd1', edited: 2, reactions: [{ emoji: '🌱', by: '4242', name: 'Fern' }], ingestionState: 'complete', stopped: false, continuation: { provider: 'fixture', model: 'fixture-model', reasoningContent: 'thought' },
  attachmentFiles: [{ fileName: 'bed.png', path: 'garden/bed.png', kind: 'image', warning: false, mime: 'image/png', metadata: attachment.metadata }], attachmentIds: ['a1'], attachments: [{ mime: 'image/png', dataBase64: 'AA==' }], activityRunId: 'r1',
  error: false, failure: 'busy', failureCode: 'PROVIDER_BUSY', spill: { file: 'k1.txt', bytes: 10, chars: 10 }, runtimeContext: false, images: [{ name: 'bed.png', path: 'garden/bed.png', key: 'k', mime: 'image/png', width: 2, height: 2, bytes: 10, page: 1 }],
  question: { id: 'q1', header: 'Bed', options: [option], recommended: 0, allowOther: true }, answer: { questionId: 'q1', option: 0 }
}
const thread: Full<AiChatThread> = {
  id: 'fern', title: 'Fern', titleOrigin: 'manual', titleRevision: 1, createdAt: 1, updatedAt: 2, configurationRevision: 3, configurationHash: 'hash', instructionsPath: 'fern/instructions.md', projectId: 'p1', profileId: 'default', model, reasoningEffort: 'high', pinned: true, mode: 'plan',
  source: 'telegram', channelId: 'bot', chatRef: '4242', channelName: 'Field bot', channelIdentity: 'Fern', channelSenderId: '4242', channelTopicId: '7', channelChatType: 'supergroup', commands: [command], messages: [message], pendingMessages: [{ id: 'w1', text: 'And the moss', attachments: [attachment] }],
  plan: { id: 'plan', text: 'Water both beds', status: 'review', revision: 1, artifactHash: 'hash', instructionSnapshotId: 'snapshot', directory: 'garden', place: 'valley' },
  question: { id: 'q1', short: '0f8f', messageId: 'm1', askedAt: 1, question: 'Which bed?', header: 'Bed', options: [option], recommended: 0, allowOther: true, place: 'valley' }
}
const turn: Full<QueuedTurn> = {
  id: 't1', conversationId: 'fern', text: 'Water the bed', attachments: [attachment], createdAt: 1, priority: 0, editing: false, compact: false, compactFocus: 'beds', admissionPending: false, targetReference: 'window', targetFallback: 'sole-window', inputFingerprint: 'print',
  questionId: 'q1', answerOption: 0, channelActor: { senderId: '4242', topicId: '7', chatType: 'supergroup' }, place: 'valley', besideQuestion: 'q1', callbackData: 'q:0f8f:0', refused: 'm1'
}
const session: Full<SessionSnapshot> = {
  conversationId: 'fern', revision: 4, state: 'INFERRING', runId: 'r1', streamingText: 'Water', queue: [turn], currentTurn: turn, paused: false, error: 'busy', thread, retry: { attempt: 1, max: 2, until: 5000, reason: 'PROVIDER_BUSY' },
  context: { inputTokens: 9000, capacity: 32000, reservedTokens: 6400, availableTokens: 16600, usedFraction: 0.28, estimated: false, model: 'fixture-model', compacting: false, breakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 6000 } }
}
const compaction: Full<Extract<Answer<AssistantRuntime['compact']>, { compaction: unknown }>> = {
  outcome: 'completed', compaction: { id: 'c1', reason: 'manual', startedAt: 1, endedAt: 2, outcome: 'completed', contextBefore: 9000, contextAfter: 3000, trimmed: 1, summarized: 4, keepFromId: 'm1', summary: 'Both beds were watered.', error: 'busy' }
}
const chats: Full<{ chats: Answer<typeof listChats> }> = { chats: [{ id: 'fern', title: 'Fern', updatedAt: 2, preview: 'Watered.', projectId: 'p1', model, reasoningEffort: 'high', profileId: 'default', source: 'telegram', channelId: 'bot', channelName: 'Field bot', channelIdentity: 'Fern', commands: [command], pinned: true }] }
const providers: Full<{ providers: AiProviderStatus[] }> = { providers: [{
  provider: 'fixture', name: 'Fixture', description: 'For tests', icon: 'leaf', capabilities: ['chat'], configured: true, authMode: 'key', authSources: { envKey: true, savedKey: true, savedKeyUnreadable: false, savedKeyUnchecked: false }, baseUrl: 'https://example.com',
  models: [{ provider: 'fixture', id: 'fixture-model', label: 'Fixture model', reasoningEfforts: ['high'], tools: true, web: false, contextWindow: 32000 }]
}] }
const settings: Full<SettingsDocument> = { revision: 1, values: {
  schemaVersion: 2, showTelegram: true, showWhatsApp: true, sidebarChronological: false, telegramChronological: false, whatsappChronological: false, defaultProfileId: 'default', defaultModel: 'greenhouse:fixture-model', imageReader: 'greenhouse:fixture-model', attachmentFolder: 'garden', sendOnEnter: true, showTimestamps: true,
  automaticChatNaming: true, importMaxBytes: 1024, commandReporting: 'concise', disabledSkills: ['moss'], instructions: { global: 'a.md', realm: 'b.md', external: 'c.md', tools: 'd.md', plan: 'e.md', telegram: 'f.md', whatsapp: 'g.md', chatNaming: 'h.md' }
} }
const status: Full<ConfigurationStatus> = { settingsRevision: 1, notes: [{ id: 'global', group: 'instructions', path: 'a.md', key: 'global' }], diagnostics: [{ path: 'a.md', message: 'Not readable', retained: true }] }
const note: Full<ConfigurationDraft> = { revision: 1, settingsRevision: 1, path: 'a.md', body: 'Be brief.', includes: ['b.md'], hash: 'a'.repeat(64) }
const conversation: Full<{ revision: number; values: z.infer<typeof conversationSettingsSchema> }> = { revision: 1, values: { schemaVersion: 1, model, profileId: 'default', reasoningEffort: 'high', commands: [command], includes: ['b.md'] } }
const project = { revision: 1, values: { name: 'Garden', instructions: 'Be brief.', includes: ['b.md'] } }
// A read personality also carries the two keys of its note that its type leaves out.
const personality: Full<AiPersonality & { schemaVersion: 1; includes: string[] }> = { id: 'coach', name: 'Coach', isDefault: true, instructions: 'Be brief.', routing, configurationRevision: 1, configurationRevisions: { 'settings.v2.md': 1 }, instructionsPath: 'coach.md', routingPath: 'coach.md', schemaVersion: 1, includes: ['b.md'] }
const commands: Full<Answer<typeof readCommandsSnapshot>> = { commands: [command], configurationRevisions: { 'commands/water.md': 1 } }
const guardRule = { decision: 'confirm', allowPreApproval: true } as const
const connection: Full<Omit<z.infer<typeof channelSchema>, 'includes'> & { guard?: GuardOverrides }> = {
  type: 'whatsapp', name: 'Field phone', allowFrom: ['15550100001'], enabled: true, defaultProfile: 'default', instructionsPath: 'a.md', defaultRouting: routing, commands: [command], phoneNumberId: '1', graphVersion: 'v21.0', webhookPort: 8080, publicCallbackUrl: 'https://example.com/hook',
  guard: { tools: { a: guardRule }, commands: { b: guardRule }, fileReadOverrides: { c: guardRule }, fileWriteOverrides: { d: guardRule }, blocked: ['e'] }
}
const channels = { connections: { phone: connection }, configurationRevisions: { 'channels/index.md': 1 } }
const application: Full<Answer<typeof channelManager.reconcileConfiguration>> = { state: 'deferred', connectionIds: ['phone'], reason: 'Restart is pending' }
const rules: Full<{ rules: Answer<typeof readRules> }> = { rules: [{ name: 'review', content: 'Verify.', configurationRevision: 1 }] }

const answers: Record<string, unknown> = {
  ask: 'North.', 'providers-reload': providers, 'create-chat': thread, 'update-chat': thread, 'update-properties': thread, 'send-message': thread, 'stop-chat': { id: 'fern', stopped: true },
  'session.snapshot': session, 'session.submit': session, 'session.stop': null, 'session.resume': null, 'session.queue': null, 'session.steer': null, 'session.compact': compaction, 'session.plan': null,
  listChats: chats, readChat: { thread }, renameChat: null, setChatPinned: null, clearChat: null, deleteChat: null,
  'configuration.read': settings, 'configuration.patch': settings, 'configuration.policy.patch': settings, 'configuration.status': status, 'configuration.link': status, 'configuration.note': note, 'configuration.note.set': note,
  'configuration.conversation': conversation, 'configuration.conversation.set': conversation, 'configuration.project': project, 'configuration.project.set': project,
  'configuration.profiles': { personalities: [personality] }, 'configuration.profile': { personality }, 'configuration.profile.save': { personality }, 'configuration.profile.delete': null,
  'configuration.commands': commands, 'configuration.commands.set': commands, 'configuration.channels': channels, 'configuration.channels.set': { ...channels, application }, 'configuration.rules': rules, 'configuration.rule.set': null
}
const receipt: Pick<Full<DeliveryReceipt>, 'state' | 'providerMessageIds'> = { state: 'ACCEPTED', providerMessageIds: ['900'] }

describe('the declared output of a command', () => {
  it('has an answer here for every command', () => {
    expect(Object.keys(answers).sort()).toEqual(commandContracts.map(entry => entry.command.id).sort())
  })

  it.each(commandContracts.map(entry => [entry.command.id, entry] as const))('%s takes its answer with every field set', (id, { output }) => {
    output(answers[id])
    expect(output.errors ?? []).toEqual([])
  })

  it('takes every state a conversation can have', () => {
    const { output } = commandContracts.find(entry => entry.command.id === 'session.snapshot')!
    for (const state of sessionStates) expect(output({ ...session, state }), state).toBe(true)
  })

  // The workflow blocks hold their own copy of these schemas, once for the block and once for its output.
  const nodes = config.runtime.services.flatMap(service => service.metadata?.workflow?.nodes ?? [])
  it.each(nodes.map(node => [node.id, node] as const))('the workflow block %s takes the same answer', (id, node) => {
    const answer = id === 'telegram.send' ? { deliveryId: 'd1', conversationId: 'fern', ...receipt } : answers[id]
    expect(answer).not.toBeUndefined()
    const wrapped = Object.keys(node.outputSchema.properties).join() === 'value'
    for (const schema of [node.outputSchema, ...node.outputs.map(port => port.schema)]) {
      const check = new Ajv({ strict: false, allowUnionTypes: true, validateFormats: false }).compile(schema)
      check(wrapped ? { value: answer } : answer)
      expect(check.errors ?? []).toEqual([])
    }
  })
})
