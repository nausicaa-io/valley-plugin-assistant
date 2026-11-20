import './backendFileFixture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'



import {
  deletePersonality,
  listPersonalities,
  readConfig,
  readPersonality,
  saveInstructions,
  savePersonality
} from '../src/backend/store'

let root: string
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'personalities-'))
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network disabled in tests') }))
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await fs.rm(root, { recursive: true, force: true })
})

const chorus = (...p: string[]): string => join(root, '.valley', 'plugins', 'data', 'assistant', ...p)
const exists = (p: string): Promise<boolean> => fs.access(p).then(() => true, () => false)

describe('personalities', () => {
  it('seeds complete defaults in a canonical Markdown personality', async () => {
    const cfg = await readConfig(root)
    expect(cfg.instructions).toContain('Default personality')
    expect(await exists(chorus('personalities', 'default', 'profile.json'))).toBe(false)
    expect(await listPersonalities(root)).toEqual([expect.objectContaining({ id: 'default', instructionsPath: '.valley/plugins/data/assistant/personalities/default/instructions.md' })])
  })

  it('readConfig reads instructions/routing from the default personality', async () => {
    await saveInstructions(root, 'CUSTOM BRIEF', (await readPersonality(root, 'default'))!.configurationRevision!)
    const cfg = await readConfig(root)
    expect(cfg.instructions).toBe('CUSTOM BRIEF')
  })

  it('exactly one default — claiming it clears the flag on the previous default', async () => {
    await savePersonality(root, {
      configurationRevision: (await readPersonality(root, 'default'))!.configurationRevision,
      id: 'default',
      name: 'Default',
      isDefault: true,
      instructions: 'default',
      routing: { auto: true, default: { provider: 'openai', model: 'gpt-5' }, rules: [] }
    })
    await savePersonality(root, {
      configurationRevision: 0,
      configurationRevisions: (await listPersonalities(root))[0].configurationRevisions,
      id: 'coder',
      name: 'Coder',
      isDefault: true,
      instructions: 'code well',
      routing: { auto: true, default: { provider: 'anthropic', model: 'claude-opus-4-8' }, rules: [] }
    })
    const list = await listPersonalities(root)
    expect(list.filter((p) => p.isDefault)).toHaveLength(1)
    expect(list.find((p) => p.isDefault)?.id).toBe('coder')
    expect((await readPersonality(root, 'default'))?.isDefault).toBe(false)
  })

  it('never deletes the default personality', async () => {
    await savePersonality(root, {
      configurationRevision: (await readPersonality(root, 'default'))!.configurationRevision,
      id: 'default',
      name: 'Default',
      isDefault: true,
      instructions: 'default',
      routing: { auto: true, default: { provider: 'openai', model: 'gpt-5' }, rules: [] }
    })
    await deletePersonality(root, 'default', (await readPersonality(root, 'default'))!.configurationRevision!)
    expect(await readPersonality(root, 'default')).not.toBeNull()
  })
})

