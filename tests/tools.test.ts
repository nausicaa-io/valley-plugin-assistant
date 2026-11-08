import { describe, expect, it, vi } from 'vitest'
import { createMockValleyApi } from './mock'
import {
  AGENT_TOOL_PROVIDER_V1,
  createAgentToolProvider
} from '@valley/plugin-sdk'
import type { GuardFilesPolicy } from '@valley/plugin-sdk/guard/types'
import { buildTools, isVisitable } from '../src/agent/tools'
import { targetForTool } from '../src/agent/loop'

const tool = (api: ReturnType<typeof createMockValleyApi>['api'], name: string) =>
  buildTools(api).find((candidate) => candidate.name === name)!

describe('assistant tools', () => {
  it('reads and searches neutral realm fixtures through host APIs', async () => {
    const entries = [
      { title: 'Fern survey', relPath: 'Plants/fern-survey.md' },
      { title: 'Mushroom atlas', relPath: 'Fungi/atlas.md' }
    ]
    const mock = createMockValleyApi({ files: { 'Plants/fern-survey.md': '# Fern survey' } })
    mock.api.commands.register<{ query?: string }, typeof entries>({
      id: 'search:files',
      label: 'Search files',
      sideEffect: 'read',
      run: (input) => {
        const query = String(input?.query ?? '').toLowerCase()
        return entries.filter((entry) =>
          entry.title.toLowerCase().includes(query) || entry.relPath.toLowerCase().includes(query)
        )
      }
    })

    expect(await tool(mock.api, 'read_file').run({ path: 'Plants/fern-survey.md' }))
      .toMatchObject({ text: '# Fern survey', output: '# Fern survey' })
    const found = await tool(mock.api, 'search_realm').run({ query: 'fern' })
    expect(found).toContain('Plants/fern-survey.md')
    expect(found).not.toContain('Fungi/atlas.md')
  })

  it('routes generic file mutations through the files driver', async () => {
    const mock = createMockValleyApi()
    const path = 'Biodiversity/specimens.jsonl'

    expect(await tool(mock.api, 'write_file').run({ path, content: '{"species":"fern"}' }))
      .toContain(`Wrote ${path}`)
    expect(await tool(mock.api, 'list_dir').run({ path: 'Biodiversity' })).toContain(path)
    expect(await tool(mock.api, 'delete_file').run({ path })).toContain(`Deleted ${path}`)
    expect(mock.driverCalls).toEqual(expect.arrayContaining([
      {
        driver: 'files',
        method: 'writeFileGuarded',
        payload: { relPath: path, content: '{"species":"fern"}', expected: null }
      },
      { driver: 'files', method: 'deleteFile', payload: { relPath: path } }
    ]))
  })

  it('requires an existing-file read in the same conversation before replacing text', async () => {
    const mock = createMockValleyApi({ files: { 'Note.md': 'Original' } })
    const tools = buildTools(mock.api)
    const read = tools.find(tool => tool.name === 'read_file')!
    const write = tools.find(tool => tool.name === 'write_note')!
    expect(await write.run({ path: 'Note.md', content: 'Blind write' })).toContain('Read Note.md')
    await read.run({ path: 'Note.md' }, { conversationId: 'one' })
    expect(await write.run({ path: 'Note.md', content: 'Wrong conversation' }, { conversationId: 'two' })).toContain('Read Note.md')
    expect(await write.run({ path: 'Note.md', content: 'Approved edit' }, { conversationId: 'one' })).toContain('Wrote Note.md')
    expect(await mock.api.realm.readFile('Note.md')).toBe('Approved edit')
    expect(mock.driverCalls).toContainEqual(expect.objectContaining({ driver: 'notes', method: 'writeMarkdownGuarded', payload: expect.objectContaining({ expected: expect.objectContaining({ hash: expect.any(String) }) }) }))
  })

  it('keeps the full read revision while clipping output and rejects a concurrent write without replay', async () => {
    const source = 'Long content'.repeat(1000)
    const mock = createMockValleyApi({ files: { 'Data.txt': source } })
    const tools = buildTools(mock.api)
    const read = tools.find(tool => tool.name === 'read_file')!
    const write = tools.find(tool => tool.name === 'write_file')!
    const output = await read.run({ path: 'Data.txt', maxChars: 20 })
    expect(output).toMatchObject({ output: source })
    expect((output as { text: string }).text.length).toBeLessThan(source.length)
    await mock.api.realm.writeFile('Data.txt', 'Newer human edits')
    expect(await write.run({ path: 'Data.txt', content: 'Stale agent edit' })).toContain('changed')
    expect(await write.run({ path: 'Data.txt', content: 'Retry' })).toContain('Read Data.txt')
    expect(await mock.api.realm.readFile('Data.txt')).toBe('Newer human edits')
    expect(mock.driverCalls.filter(call => call.method === 'writeFileGuarded')).toHaveLength(0)
  })

  it('does not bypass denied driver reads or guarded writes with realm capability calls', async () => {
    const mock = createMockValleyApi({ files: { 'Note.md': 'Original' } })
    const realmRead = vi.spyOn(mock.api.realm, 'readTextDocument')
    const realmWrite = vi.spyOn(mock.api.realm, 'writeTextDocumentGuarded')
    const readDriver = vi.spyOn(mock.api.drivers.files, 'readTextDocument').mockResolvedValueOnce({ ok: false, error: 'Blocked by Guards' })
    const tools = buildTools(mock.api)
    const read = tools.find(tool => tool.name === 'read_file')!
    const write = tools.find(tool => tool.name === 'write_file')!
    expect(await read.run({ path: 'Note.md' })).toContain('Blocked by Guards')
    expect(readDriver).toHaveBeenCalledOnce()
    await read.run({ path: 'Note.md' })
    const guarded = vi.spyOn(mock.api.drivers.files, 'writeTextDocumentGuarded').mockResolvedValue({ ok: false, error: 'Blocked by Guards' })
    expect(await write.run({ path: 'Note.md', content: 'Denied' })).toContain('Blocked by Guards')
    expect(guarded).toHaveBeenCalledOnce()
    expect(realmRead).not.toHaveBeenCalled()
    expect(realmWrite).not.toHaveBeenCalled()
    expect(await mock.api.realm.readFile('Note.md')).toBe('Original')
  })

  it('reports a committed write with newer editor conflict and requires another read', async () => {
    const mock = createMockValleyApi({ files: { 'Note.md': 'Original' } })
    const tools = buildTools(mock.api)
    await tools.find(tool => tool.name === 'read_file')!.run({ path: 'Note.md' })
    vi.spyOn(mock.api.drivers.files, 'writeTextDocumentGuarded').mockResolvedValue({ ok: true, data: { ok: true, editorConflict: true, revisionToken: null } })
    const write = tools.find(tool => tool.name === 'write_file')!
    expect(await write.run({ path: 'Note.md', content: 'Accepted' })).toContain('newer editor changes were preserved')
    expect(await write.run({ path: 'Note.md', content: 'Do not replay' })).toContain('Read Note.md')
  })

  it('discovers only commands explicitly visible to autonomous consumers', async () => {
    const mock = createMockValleyApi()
    const run = vi.fn()
    mock.api.commands.register({
      id: 'survey',
      label: 'Survey canopy',
      sideEffect: 'read',
      agentVisibility: 'discoverable',
      run
    })
    mock.api.commands.register({
      id: 'internal-index',
      label: 'Rebuild fungal index',
      sideEffect: 'read',
      agentVisibility: 'hidden',
      run: vi.fn()
    })
    mock.api.commands.register({
      id: 'human-only',
      label: 'Select active specimen',
      sideEffect: 'read',
      agentVisibility: 'forbidden',
      run: vi.fn()
    })

    const listed = await tool(mock.api, 'list_commands').run({})
    expect(listed).toContain('test-plugin:survey')
    expect(listed).not.toContain('internal-index')
    expect(listed).not.toContain('human-only')
    expect(await tool(mock.api, 'run_command').run({ id: 'test-plugin:survey' })).toContain('Ran')
    expect(run).toHaveBeenCalledOnce()
  })

  it('loads and invokes provider-owned tools through the versioned service proxy', async () => {
    const mock = createMockValleyApi()
    const run = vi.fn(async (args: Record<string, unknown>) => `Observed ${String(args.species)}`)
    const dispose = mock.provideInterop(
      AGENT_TOOL_PROVIDER_V1,
      createAgentToolProvider([{
        name: 'survey_flora',
        description: 'Record a synthetic flora observation.',
        parameters: {
          type: 'object',
          properties: { species: { type: 'string' } },
          required: ['species']
        },
        sideEffect: 'read',
        commandId: 'survey',
        run
      }]),
      'biodiversity'
    )

    const providerTool = tool(mock.api, 'survey_flora')
    expect(providerTool.dispatch).toBe('bus')
    expect(providerTool.busCommandId?.({})).toBe('biodiversity:survey')
    expect(await providerTool.run({ species: 'fern' })).toBe('Observed fern')
    expect(run).toHaveBeenCalledWith(
      { species: 'fern' },
      { approvalToken: undefined, cancellation: undefined }
    )

    dispose()
    expect(buildTools(mock.api).some((candidate) => candidate.name === 'survey_flora')).toBe(false)
    expect(await providerTool.run({ species: 'moss' }))
      .toContain('Provider biodiversity could not run survey_flora: Provider unavailable')
  })

  it('attributes direct file and provider-command guards to the actual owner', () => {
    const mock = createMockValleyApi()
    mock.provideInterop(
      AGENT_TOOL_PROVIDER_V1,
      createAgentToolProvider([{
        name: 'survey_fungi',
        description: 'Run a fungal survey.',
        parameters: { type: 'object' },
        sideEffect: 'write',
        run: async () => 'Surveyed fungi.'
      }]),
      'fungi'
    )
    const tools = buildTools(mock.api)

    expect(targetForTool(tools.find((candidate) => candidate.name === 'write_note')!, {
      path: 'Plants/observation.md',
      content: 'Fern'
    })).toEqual({
      kind: 'file',
      path: 'Plants/observation.md',
      fileOperation: 'write',
      sideEffect: 'write'
    })
    expect(targetForTool(tools.find((candidate) => candidate.name === 'survey_fungi')!, {}))
      .toEqual({ kind: 'tool', id: 'fungi:survey_fungi', sideEffect: 'write' })
  })

  it('enforces blocked and allow-listed visit scopes', () => {
    const base: GuardFilesPolicy = {
      visitMode: 'allow-all-except-blocked',
      defaultRead: { decision: 'allow' },
      defaultWrite: { decision: 'confirm', allowPreApproval: false },
      allowedToVisit: ['Plants/**'],
      allowedToWrite: ['**/*.md'],
      blocked: ['.valley/assistant', 'restricted.json'],
      readOverrides: {},
      writeOverrides: {}
    }
    expect(isVisitable('Plants/fern.md', base)).toBe(true)
    expect(isVisitable('Fungi/moss.md', base)).toBe(true)
    expect(isVisitable('.valley/assistant/state.json', base)).toBe(false)
    expect(isVisitable('Plants/fern.md', { ...base, visitMode: 'allow-listed-only' })).toBe(true)
    expect(isVisitable('Fungi/moss.md', { ...base, visitMode: 'allow-listed-only' })).toBe(false)
    expect(isVisitable('anything', null)).toBe(true)
  })
})

describe('run_command and a busy command queue', () => {
  const busy = { ok: false as const, error: { kind: 'threw' as const, code: 'PROVIDER_BUSY', outcome: 'not-applied' as const, message: 'The plugin backend is busy.' } }

  it('retries a not-applied PROVIDER_BUSY refusal once after a short pause and returns the second result', async () => {
    vi.useFakeTimers()
    try {
      const mock = createMockValleyApi()
      const execute = vi.spyOn(mock.api.commands, 'execute').mockResolvedValueOnce(busy).mockResolvedValueOnce({ ok: true, value: { saved: true } })
      const pending = tool(mock.api, 'run_command').run({ id: 'notes:save', input: { value: 'fern' } })
      await vi.advanceTimersByTimeAsync(499)
      expect(execute).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(await pending).toBe('{"saved":true}')
      expect(execute).toHaveBeenCalledTimes(2)
      expect(execute.mock.calls.map(([id, input]) => [id, input])).toEqual([['notes:save', { value: 'fern' }], ['notes:save', { value: 'fern' }]])
      execute.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy)
      const twice = tool(mock.api, 'run_command').run({ id: 'notes:save' })
      await vi.advanceTimersByTimeAsync(500)
      expect(await twice).toContain('The plugin backend is busy.')
      expect(execute).toHaveBeenCalledTimes(4)
    } finally { vi.useRealTimers() }
  })

  it('never sends a spent approval token again and asks for a new approval instead', async () => {
    const mock = createMockValleyApi()
    const execute = vi.spyOn(mock.api.commands, 'execute').mockResolvedValue(busy)
    const result = await tool(mock.api, 'run_command').run({ id: 'notes:delete' }, { approvalToken: 'approval-1' })
    expect(execute).toHaveBeenCalledOnce()
    expect(execute.mock.calls[0][2]).toMatchObject({ approvalToken: 'approval-1' })
    expect(result).toContain('Nothing was applied')
    expect(result).toContain('ask for a new approval')
  })

  it('does not retry other refusals', async () => {
    const mock = createMockValleyApi()
    const execute = vi.spyOn(mock.api.commands, 'execute').mockResolvedValue({ ok: false, error: { kind: 'threw', code: 'PROVIDER_UNAVAILABLE', outcome: 'not-applied', message: 'Unavailable.' } })
    expect(await tool(mock.api, 'run_command').run({ id: 'notes:save' })).toContain('Unavailable.')
    expect(execute).toHaveBeenCalledOnce()
  })
})

describe('run_command_batch and a busy command queue', () => {
  const busy = { ok: false as const, error: { kind: 'threw' as const, code: 'PROVIDER_BUSY', outcome: 'not-applied' as const, message: 'The plugin backend is busy.' } }
  const calls = [{ id: 'notes:save', input: { value: 'fern' } }, { id: 'notes:save', input: { value: 'moss' } }]
  const done = { ok: true as const, value: { results: [{ saved: true }, { saved: true }] } as never }

  it('retries a not-applied PROVIDER_BUSY refusal once after a short pause with the same preview', async () => {
    vi.useFakeTimers()
    try {
      const mock = createMockValleyApi()
      const executeBatch = vi.spyOn(mock.api.commands, 'executeBatch').mockResolvedValueOnce(busy).mockResolvedValueOnce(done)
      const pending = tool(mock.api, 'run_command_batch').run({ previewId: 'preview-1', calls })
      await vi.advanceTimersByTimeAsync(499)
      expect(executeBatch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(JSON.parse(String(await pending))).toEqual(done)
      expect(executeBatch.mock.calls.map(([sent, options]) => [sent, options.previewId, options.approvalToken])).toEqual([[calls, 'preview-1', undefined], [calls, 'preview-1', undefined]])
      executeBatch.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy)
      const twice = tool(mock.api, 'run_command_batch').run({ previewId: 'preview-2', calls })
      await vi.advanceTimersByTimeAsync(500)
      expect(String(await twice)).toContain('The plugin backend is busy.')
      expect(executeBatch).toHaveBeenCalledTimes(4)
    } finally { vi.useRealTimers() }
  })

  it('never sends a spent approval token again and asks for a new preview and approval instead', async () => {
    const mock = createMockValleyApi()
    const executeBatch = vi.spyOn(mock.api.commands, 'executeBatch').mockResolvedValue(busy)
    const result = String(await tool(mock.api, 'run_command_batch').run({ previewId: 'preview-1', calls }, { approvalToken: 'approval-1' }))
    expect(executeBatch).toHaveBeenCalledOnce()
    expect(executeBatch.mock.calls[0][1]).toMatchObject({ approvalToken: 'approval-1' })
    expect(result).toContain('Nothing was applied')
    expect(result).toContain('new approval')
  })

  it('does not retry other refusals or a cancelled run', async () => {
    const mock = createMockValleyApi()
    const executeBatch = vi.spyOn(mock.api.commands, 'executeBatch').mockResolvedValue({ ok: false, error: { kind: 'threw', code: 'PROVIDER_UNAVAILABLE', outcome: 'not-applied', message: 'Unavailable.' } })
    expect(String(await tool(mock.api, 'run_command_batch').run({ previewId: 'preview-1', calls }))).toContain('Unavailable.')
    expect(executeBatch).toHaveBeenCalledOnce()
    executeBatch.mockResolvedValue(busy)
    const controller = new AbortController()
    controller.abort()
    expect(String(await tool(mock.api, 'run_command_batch').run({ previewId: 'preview-1', calls }, { cancellation: controller.signal as never }))).toContain('The plugin backend is busy.')
    expect(executeBatch).toHaveBeenCalledTimes(2)
  })
})
