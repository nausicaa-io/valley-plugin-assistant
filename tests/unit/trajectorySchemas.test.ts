import { describe, expect, it } from 'vitest'
import { TrajectoryRecorder, schemaId, type TrajectorySink } from '../../src/backend/trajectory/recorder'
import { clearTrajectory, trajectoryDetail, trajectorySink } from '../../src/backend/trajectory/store'
import { memoryStore } from '../memoryFiles'
import type { AiMessage, AiToolDef } from '../../src/types'
import type { StoredTrajectoryRecord, TrajectoryToolSchema } from '../../src/trajectory/types'

const read: AiToolDef = { name: 'files_read', description: 'Read a realm file.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
const write: AiToolDef = { name: 'files_write', description: 'Write a realm file.', parameters: { type: 'object', properties: { path: { type: 'string' }, text: { type: 'string' } } } }

function memorySink() {
  const rows = new Map<string, StoredTrajectoryRecord>(), schemas: TrajectoryToolSchema[][] = []
  const value: TrajectorySink = {
    write: async record => { rows.set(record.id, record) },
    emit: () => {},
    writeSchemas: async batch => { schemas.push(batch) }
  }
  return { value, rows, schemas, ordered: () => [...rows.values()].sort((a, b) => a.position - b.position) }
}

describe('trajectory tool schemas', () => {
  it('stores each distinct definition once per turn and links model steps and tool calls to it', async () => {
    const sink = memorySink(), recorder = new TrajectoryRecorder('fern-chat', 'run-1', sink.value, () => 1000)
    const first = recorder.model('fixture-model', { messages: [], tools: 2, definitions: [read, write], options: { provider: 'fixture', reasoningEffort: 'high', temperature: Number.NaN } })
    first.finish({ text: '', callIds: ['k1'] })
    recorder.tool({ id: 'k1', name: 'files_read', arguments: { path: 'fern.md' } }).finish('fern text')
    const second = recorder.model('fixture-model', { messages: [], tools: 2, definitions: [read, { ...write, description: 'Write or replace a realm file.' }] })
    second.finish({ text: '', callIds: ['k2', 'k3'] })
    recorder.tool({ id: 'k2', name: 'files_write', arguments: {} }).finish('ok')
    recorder.tool({ id: 'k3', name: 'not_offered', arguments: {} }).finish('ok')
    recorder.close('completed')
    await recorder.flush()
    const [model1, tool1, model2, tool2, tool3] = sink.ordered()
    expect(sink.schemas.map(batch => batch.map(schema => schema.name))).toEqual([['files_read', 'files_write'], ['files_write']])
    expect(sink.schemas[0][0]).toEqual({ id: schemaId(read), conversationId: 'fern-chat', name: 'files_read', description: 'Read a realm file.', parameters: read.parameters })
    expect(model1.schemaIds).toEqual([schemaId(read), schemaId(write)])
    expect(model1.options).toEqual({ provider: 'fixture', reasoningEffort: 'high', tools: 2 })
    expect(tool1.schemaId).toBe(schemaId(read))
    expect(model2.schemaIds?.[1]).not.toBe(schemaId(write))
    expect(tool2.schemaId).toBe(model2.schemaIds?.[1])
    expect(tool3).not.toHaveProperty('schemaId')
    expect(model2.options).toEqual({ tools: 2 })
  })

  it('keeps recording without a schema store and gives equal definitions equal ids', async () => {
    const rows: StoredTrajectoryRecord[] = []
    const recorder = new TrajectoryRecorder('fern-chat', 'run-1', { write: async record => { rows.push(record) }, emit: () => {} }, () => 1000)
    recorder.model('fixture-model', { messages: [], tools: 1, definitions: [read] }).finish({ text: 'Done.', callIds: [] })
    await recorder.flush()
    expect(rows.at(-1)?.schemaIds).toEqual([schemaId(read)])
    expect(schemaId({ ...read, parameters: structuredClone(read.parameters) })).toBe(schemaId(read))
    expect(schemaId(write)).not.toBe(schemaId(read))
  })

  it('serves a tool call its definition and a model step its tool names, and deletes both with the conversation', async () => {
    const store = memoryStore()
    const sink = trajectorySink({ storage: {} as never, rpc: { emit: () => {} } as unknown as Parameters<typeof trajectorySink>[0]['rpc'] }, store)
    const recorder = new TrajectoryRecorder('fern-chat', 'run-1', sink, () => 1000)
    recorder.user({ text: 'Read the fern note', attachments: 0, messageId: 'u1' })
    recorder.model('fixture-model', { messages: [], tools: 2, definitions: [write, read] }).finish({ text: '', callIds: ['k1'] })
    recorder.tool({ id: 'k1', name: 'files_read', arguments: { path: 'fern.md' } }).finish('fern text')
    recorder.close('completed')
    await recorder.flush()
    const messages: AiMessage[] = [{ role: 'user', content: 'Read the fern note', id: 'u1', ts: 1000 }, { role: 'assistant', content: '', toolCalls: [{ id: 'k1', name: 'files_read', arguments: { path: 'fern.md' } }] }, { role: 'tool', toolCallId: 'k1', name: 'files_read', content: 'fern text' }]
    const tool = await trajectoryDetail('fern-chat', 'fern-chat:run-1:2', messages, store)
    expect(JSON.parse(tool?.schema ?? '{}')).toEqual({ name: 'files_read', description: 'Read a realm file.', parameters: read.parameters })
    expect(tool?.output).toBe('fern text')
    const model = await trajectoryDetail('fern-chat', 'fern-chat:run-1:1', messages, store)
    expect(model?.tools).toEqual(['files_read', 'files_write'])
    expect(model).not.toHaveProperty('schema')
    const user = await trajectoryDetail('fern-chat', 'fern-chat:run-1:0', messages, store)
    expect(user).not.toHaveProperty('schema')
    expect(user).not.toHaveProperty('tools')
    // Each definition is stored once, in the chat's tool-schemas.json; the records are lines of its trajectory.jsonl.
    expect(Object.keys(JSON.parse(store.memory.text(store.file('fern-chat', 'tool-schemas.json'))!))).toHaveLength(2)
    expect(new Set(store.memory.text(store.file('fern-chat', 'trajectory.jsonl'))!.trim().split('\n').map(line => JSON.parse(line).id)).size).toBe(3)
    await clearTrajectory('fern-chat', undefined, store)
    expect(store.memory.tree(store.dir('fern-chat'))).toEqual([])
  })
})
