import type { PluginBackendOperationContext } from '@valley/plugin-sdk'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import type { AiChatThread } from '../types'
import type { ChatStore, PlanRecord } from './persistence/chatStore'
import { compileInstructions, type InstructionScope } from './configuration/instructions'
import { relativeAssistantNote } from './configuration/markdown'
import { projectConfigurationNote } from './configuration/conversations'
import { configurationDiagnostics } from './configuration/settings'
import { backendApi, REALM_ROOT } from './runtime'
import { channelManager } from './channels/manager'

export type PlanFiles = Record<'plan.md' | 'tasks.md' | 'acceptance.md' | 'decisions.md', string>
export const planHash = (files: PlanFiles) => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(Object.keys(files).sort().map(name => [name, files[name as keyof PlanFiles]])))))
export interface SavedPlan {
  id: string
  conversationId: string
  revision: number
  artifactHash: string
  instructionSnapshotId: string
  instructionScope?: InstructionScope
  directory: string
  status: 'review' | 'approved' | 'changes'
  createdAt: number
}
export function instructionContext(thread: AiChatThread) {
  return { conversationId: thread.id, mode: thread.mode ?? 'execute' as const, context: thread.projectId ? 'MIXED' as const : 'REALM' as const, profileId: thread.profileId, source: thread.source, conversationInstruction: thread.instructionsPath, projectInstruction: thread.projectId ? relativeAssistantNote(projectConfigurationNote(thread.projectId)) : undefined }
}
const saved = (record: PlanRecord | undefined): SavedPlan | null => record && record.status !== 'draft' ? record : null

export const PLAN_FILES = ['acceptance.md', 'decisions.md', 'plan.md', 'tasks.md'] as const

/**
 * Plans of a conversation: each revision is a `plan` record in the chat's history, and its artifacts are written by this
 * plugin into the chat's own folder (21 Nov): `chats/<id>/plans/r<n>/` holds plan.md, tasks.md, acceptance.md,
 * decisions.md and instructions.md, the instruction snapshot the review is bound to. Revisions are numbered across the
 * chat, a revision's folder is written once and never replaced, and it goes with the chat (deletion, `/clear`).
 */
export class PlanService {
  constructor(private store: ChatStore, private api: PluginBackendOperationContext['api'] = backendApi()) {}
  async reserveRevision(thread: AiChatThread, id: string): Promise<number> {
    return this.store.transact<number>(thread.id, log => {
      // Numbered across the chat, so every revision has its own `plans/r<n>/` folder whichever plan it belongs to.
      const revision = Math.max(thread.plan?.revision ?? 0, ...[...log.plans.values()].map(value => value.revision)) + 1
      return { events: [{ type: 'plan', plan: { id, revision, conversationId: thread.id, status: 'draft', createdAt: Date.now() } }], value: revision }
    })
  }
  /** The folder of a revision's artifacts, realm-relative as the composer's file buttons and `files()` use it. */
  revisionDirectory(conversationId: string, revision: number): string { return `${this.store.plansDir(conversationId)}/r${revision}`.slice(this.store.root.length + 1) }
  async present(thread: AiChatThread, _scopeId: string, id: string, revision: number, files: PlanFiles, instructions: { hash: string; text: string }, instructionScope?: InstructionScope): Promise<SavedPlan> {
    if (thread.mode !== 'plan') throw new Error('Plan artifacts can only be saved in planning mode')
    const directory = this.revisionDirectory(thread.id, revision), absolute = `${this.store.root}/${directory}`
    // A revision is written once: its folder must not exist yet (an earlier attempt of this turn may have left files).
    if ((await this.store.files.list(absolute)).length) throw new Error('Plan revision already exists; create a new revision')
    for (const name of PLAN_FILES) await this.store.files.write(`${absolute}/${name}`, files[name])
    await this.store.files.write(`${absolute}/instructions.md`, instructions.text)
    const hash = planHash(files)
    const plan: SavedPlan = { id, revision, conversationId: thread.id, artifactHash: hash, instructionSnapshotId: instructions.hash, instructionScope, directory, status: 'review', createdAt: Date.now() }
    await this.store.append(thread.id, [{ type: 'plan', plan }])
    return plan
  }
  /** The instruction snapshot a revision is bound to, as saved with it. */
  async instructions(plan: SavedPlan): Promise<string> {
    const text = await this.store.files.read(`${this.store.root}/${plan.directory}/instructions.md`)
    if (text === null) throw new Error('The plan\'s instruction snapshot is missing. Refine and review a new revision.')
    return text
  }
  async validate(thread: AiChatThread, expected: { planId: string; revision: number; artifactHash: string; instructionSnapshotId: string }): Promise<SavedPlan> {
    const plan = saved((await this.store.log(thread.id)).plans.get(`${expected.planId}:${expected.revision}`))
    if (!plan || plan.conversationId !== thread.id || plan.status !== 'review' || thread.plan?.id !== plan.id || thread.plan.revision !== plan.revision || thread.plan.status !== 'review') throw new Error('This plan revision is no longer awaiting approval')
    if (plan.artifactHash !== expected.artifactHash || plan.instructionSnapshotId !== expected.instructionSnapshotId) throw new Error('The reviewed plan has changed')
    await this.verify(thread, plan)
    return plan
  }
  async files(plan: SavedPlan): Promise<PlanFiles> {
    const files = {} as PlanFiles
    for (const name of PLAN_FILES) {
      const text = await this.store.files.read(`${this.store.root}/${plan.directory}/${name}`)
      if (text === null) throw new Error('Plan files changed after review. Refine and review a new revision.')
      files[name] = text
    }
    if (planHash(files) !== plan.artifactHash) throw new Error('Plan files changed after review. Refine and review a new revision.')
    return files
  }
  async verifyApproved(thread: AiChatThread, turnId: string) {
    const key = turnId.slice('approval:'.length)
    const log = await this.store.log(thread.id)
    const plan = saved(log.plans.get(key)), approval = log.approvals.get(key)
    if (!plan || !approval || plan.status !== 'approved' || plan.conversationId !== thread.id || thread.plan?.id !== plan.id || thread.plan.revision !== plan.revision || approval.artifactHash !== plan.artifactHash || approval.instructionSnapshotId !== plan.instructionSnapshotId) throw new Error('This implementation approval is no longer valid')
    await this.verify(thread, plan)
  }
  private async verify(thread: AiChatThread, plan: SavedPlan) {
    await this.files(plan)
    const channel = thread.channelId ? (await channelManager.list(REALM_ROOT, this.api)).find(value => value.id === thread.channelId) : undefined
    const instructions = await compileInstructions(REALM_ROOT, { ...plan.instructionScope, ...instructionContext(thread), mode: 'plan', channelInstruction: channel?.instructionsPath }, this.api)
    if (configurationDiagnostics().length || instructions.retained || instructions.error || instructions.hash !== plan.instructionSnapshotId) throw new Error('Instructions changed or contain errors. Refine the plan before approval.')
    // The saved snapshot is the one the review showed: it must still be the text those instructions compile to.
    if (await this.instructions(plan) !== instructions.text) throw new Error('The plan\'s instruction snapshot changed after review. Refine and review a new revision.')
  }
}
