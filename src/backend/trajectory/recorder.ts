import type { AiMessage, AiToolCall, AiToolDef } from '../../types'
import { detailOf, previewText, summaryOf, toolResultFailed, toolResultPreview } from '../../trajectory/records'
import { estimateTokens, textTokens } from '../context/tokenMeter'
import type { StoredTrajectoryRecord, TrajectoryContextSource, TrajectoryRecord, TrajectoryRequestOptions, TrajectoryToolSchema } from '../../trajectory/types'

export interface TrajectorySink {
  write(record: StoredTrajectoryRecord): Promise<void>
  emit(record: TrajectoryRecord): void
  /** Stores tool definitions; one write per distinct definition and turn. */
  writeSchemas?(schemas: TrajectoryToolSchema[]): Promise<void>
}

export interface ModelUsage {
  inputTokens?: number
  cachedInputTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}

export interface ModelStep {
  firstToken(): void
  finish(result: ModelUsage & { text: string; callIds: string[]; calls?: readonly AiToolCall[]; reasoning?: string }): void
  /** `written` is what the model had sent when it ended; without it the request never went out. */
  fail(error: unknown, cancelled: boolean, written?: ModelUsage & { text: string; calls?: readonly AiToolCall[] }): void
}

export interface ToolStep {
  /** `spill` names the file that keeps a result above the spill limit; the record then holds no copy of it. */
  finish(result: string, spill?: { file: string; bytes: number; chars: number }): void
  fail(error: unknown, cancelled: boolean): void
}

/** What the model bridge reports about each provider request. */
export interface ModelTrace {
  model(model: string, input: { messages: readonly AiMessage[]; tools: number; definitions?: readonly AiToolDef[]; options?: TrajectoryRequestOptions }): ModelStep
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const known = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

function fnv(text: string, seed: number): string {
  let hash = seed
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0
  return hash.toString(16).padStart(8, '0')
}

/** Content id of a tool definition: equal definitions share one stored row per conversation. */
export function schemaId(definition: AiToolDef): string {
  const text = JSON.stringify([definition.name, definition.description ?? '', definition.parameters ?? {}])
  return `${fnv(text, 0x811c9dc5)}${fnv(text, 0x050c5d1f)}`
}

function requestOptions(options: TrajectoryRequestOptions | undefined, tools: number): TrajectoryRequestOptions {
  const value: TrajectoryRequestOptions = { tools }
  if (typeof options?.provider === 'string' && options.provider) value.provider = options.provider
  if (typeof options?.reasoningEffort === 'string' && options.reasoningEffort) value.reasoningEffort = options.reasoningEffort
  for (const key of ['temperature', 'maxTokens'] as const) if (typeof options?.[key] === 'number' && Number.isFinite(options[key])) value[key] = options[key]
  return value
}

/**
 * Records one turn's steps with host-side timings. Every write is one row upsert queued behind the previous one and never
 * awaited by the turn; a failed write is logged and dropped, so recording can neither slow nor stop a turn.
 */
export class TrajectoryRecorder implements ModelTrace {
  readonly turnStartedAt: number
  private position = 0
  private chain: Promise<void> = Promise.resolve()
  private readonly open = new Map<string, StoredTrajectoryRecord>()
  private readonly modelByCall = new Map<string, string>()
  private readonly schemasByModel = new Map<string, Map<string, string>>()
  private readonly writtenSchemas = new Set<string>()
  private closed = false

  constructor(readonly conversationId: string, readonly turnId: string, private readonly sink: TrajectorySink, private readonly now: () => number = Date.now, private readonly log: (message: string, error: unknown) => void = (message, error) => console.warn(message, errorText(error))) {
    this.turnStartedAt = now()
  }

  private create(fields: Omit<StoredTrajectoryRecord, 'id' | 'conversationId' | 'turnId' | 'turnStartedAt' | 'position'>): StoredTrajectoryRecord {
    const position = this.position++
    return { id: `${this.conversationId}:${this.turnId}:${position}`, conversationId: this.conversationId, turnId: this.turnId, turnStartedAt: this.turnStartedAt, position, ...fields }
  }

  private save(record: StoredTrajectoryRecord): void {
    if (record.state === 'running') this.open.set(record.id, record)
    else this.open.delete(record.id)
    const copy = structuredClone(record)
    try { this.sink.emit(summaryOf(copy)) } catch (error) { this.log('[assistant] trajectory update was not published', error) }
    this.chain = this.chain.then(() => this.sink.write(copy)).catch(error => this.log('[assistant] trajectory record was not saved', error))
  }

  private guard(work: () => void): void {
    try { work() } catch (error) { this.log('[assistant] trajectory step was not recorded', error) }
  }

  user(input: { text: string; attachments: number; messageId?: string }): void {
    this.guard(() => {
      const at = this.now()
      this.save(this.create({ kind: 'user', state: 'completed', text: previewText(input.text), startedAt: at, completedAt: at, attachments: input.attachments, ...(input.messageId ? { messageId: input.messageId } : {}), detail: detailOf({ input: input.text }) }))
    })
  }

  context(input: { source: TrajectoryContextSource; text: string; startedAt: number; completedAt?: number; failed?: boolean }): void {
    this.guard(() => {
      this.save(this.create({ kind: 'context', state: input.failed ? 'failed' : 'completed', source: input.source, text: previewText(input.text), startedAt: input.startedAt, completedAt: input.completedAt ?? this.now(), detail: detailOf({ input: input.text }) }))
    })
  }

  private schemas(definitions: readonly AiToolDef[] | undefined): Map<string, string> | undefined {
    if (!definitions?.length) return undefined
    const byName = new Map<string, string>(), fresh: TrajectoryToolSchema[] = []
    for (const definition of definitions) {
      if (typeof definition?.name !== 'string' || !definition.name) continue
      const id = schemaId(definition)
      byName.set(definition.name, id)
      if (this.writtenSchemas.has(id)) continue
      this.writtenSchemas.add(id)
      fresh.push(structuredClone({ id, conversationId: this.conversationId, name: definition.name, description: definition.description ?? '', parameters: definition.parameters ?? {} }))
    }
    const write = this.sink.writeSchemas?.bind(this.sink)
    if (fresh.length && write) this.chain = this.chain.then(() => write(fresh)).catch(error => this.log('[assistant] trajectory tool schemas were not saved', error))
    return byName.size ? byName : undefined
  }

  model(model: string, input: { messages: readonly AiMessage[]; tools: number; definitions?: readonly AiToolDef[]; options?: TrajectoryRequestOptions }): ModelStep {
    let record: StoredTrajectoryRecord | undefined
    this.guard(() => {
      const latest = [...input.messages].reverse().find(message => message.role !== 'assistant' && message.role !== 'system')
      const schemas = this.schemas(input.definitions)
      record = this.create({ kind: 'model', state: 'running', text: '', model, startedAt: this.now(), options: requestOptions(input.options, input.tools), ...(schemas ? { schemaIds: [...new Set(schemas.values())] } : {}), detail: detailOf({ input: latest?.content }) })
      if (schemas) this.schemasByModel.set(record.id, schemas)
      this.save(record)
    })
    let settled = false
    const settle = (change: (value: StoredTrajectoryRecord) => void) => this.guard(() => {
      if (!record || settled) return
      settled = true
      change(record)
      record.completedAt = this.now()
      this.save(record)
    })
    // A provider that reports no tokens still counts against the budget; the estimate never stands for a reported number.
    const count = (value: StoredTrajectoryRecord, usage: ModelUsage, written: { text: string; calls?: readonly AiToolCall[]; reasoning?: string }) => {
      for (const key of ['inputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'outputTokens', 'reasoningTokens'] as const) {
        const amount = known(usage[key])
        if (amount !== undefined) value[key] = amount
      }
      const output = [written.text, written.reasoning, written.calls?.length ? written.calls : undefined].filter(Boolean)
      const estimated = {
        ...(value.inputTokens ? {} : { input: estimateTokens({ messages: [...input.messages], tools: input.definitions?.length ? [...input.definitions] : undefined }) }),
        ...(value.outputTokens || !output.length ? {} : { output: textTokens(output) })
      }
      if (Object.keys(estimated).length) value.estimated = estimated
    }
    return {
      firstToken: () => this.guard(() => {
        if (!record || settled || record.firstTokenAt !== undefined) return
        record.firstTokenAt = this.now()
        this.save(record)
      }),
      finish: result => settle(value => {
        value.state = 'completed'
        value.text = previewText(result.text)
        count(value, result, result)
        if (result.callIds.length) {
          value.callIds = [...result.callIds]
          for (const id of result.callIds) this.modelByCall.set(id, value.id)
        }
        value.detail = detailOf({ input: value.detail?.input, output: result.text, reasoning: result.reasoning })
      }),
      fail: (error, cancelled, written) => settle(value => {
        value.state = cancelled ? 'cancelled' : 'failed'
        // A request the provider refused costs nothing; one stopped, or broken off after it began to answer, does.
        if (written && (cancelled || value.firstTokenAt !== undefined)) count(value, written, written)
        if (!cancelled) value.detail = detailOf({ input: value.detail?.input, output: errorText(error) })
      })
    }
  }

  /** A call the loop renamed (see `uniqueCallIds`) still belongs to the model step that made it. */
  aliasCall(from: string, to: string): void {
    const model = this.modelByCall.get(from)
    if (model) this.modelByCall.set(to, model)
  }

  tool(call: AiToolCall): ToolStep {
    let record: StoredTrajectoryRecord | undefined
    this.guard(() => {
      const modelRecordId = this.modelByCall.get(call.id)
      const schema = modelRecordId ? this.schemasByModel.get(modelRecordId)?.get(call.name) : undefined
      record = this.create({ kind: 'tool', state: 'running', text: call.name, toolName: call.name, callId: call.id, ...(modelRecordId ? { modelRecordId } : {}), ...(schema ? { schemaId: schema } : {}), argumentsPreview: previewText(call.arguments, 120), startedAt: this.now(), detail: detailOf({ input: call.arguments }) })
      this.save(record)
    })
    let settled = false
    const settle = (change: (value: StoredTrajectoryRecord) => void) => this.guard(() => {
      if (!record || settled) return
      settled = true
      change(record)
      record.completedAt = this.now()
      this.save(record)
    })
    return {
      finish: (result, spill) => settle(value => {
        value.state = toolResultFailed(result) ? 'failed' : 'completed'
        value.resultPreview = toolResultPreview(result)
        value.detail = detailOf({ input: call.arguments, ...(spill ? {} : { output: result }) })
        if (spill) { value.spill = { ...spill }; value.detail = { ...value.detail, outputChars: spill.chars } }
      }),
      fail: (error, cancelled) => settle(value => {
        value.state = cancelled ? 'cancelled' : 'failed'
        value.resultPreview = previewText(errorText(error))
        value.detail = detailOf({ input: call.arguments, output: errorText(error) })
      })
    }
  }

  /** Ends the turn: steps still running were cut off by a stop or a failure. */
  close(outcome: 'completed' | 'failed' | 'cancelled'): void {
    if (this.closed) return
    this.closed = true
    this.guard(() => {
      const at = this.now()
      for (const record of [...this.open.values()]) {
        record.state = outcome === 'failed' ? 'failed' : 'cancelled'
        record.completedAt = at
        this.save(record)
      }
    })
  }

  /** Waits for queued writes, at most `timeoutMs`; never rejects. */
  async flush(timeoutMs = 2000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    // valley-plugin: timeout bounding the trajectory flush at the end of a turn, cleared when it settles
    await Promise.race([this.chain, new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs) })])
    clearTimeout(timer)
  }
}
