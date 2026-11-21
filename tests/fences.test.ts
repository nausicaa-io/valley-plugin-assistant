import { describe, expect, it, vi, beforeEach } from 'vitest'
import { memoryFiles } from './memoryFiles'
const store = vi.hoisted(() => ({ files: undefined as unknown as ReturnType<typeof import('./memoryFiles').memoryFiles> }))
vi.mock('../src/backend/persistence/files', () => ({ hostFiles: () => store.files }))
vi.mock('../src/backend/runtime', () => ({ backendApi: () => ({}), REALM_ROOT: '/realm' }))
import { FENCE_LIMITS, fenceCachePath, readFences, updateFences, writingSection, type FenceEntry } from '../src/backend/fences'

const fence = (language: string, pluginId: string | null, extra: Partial<FenceEntry> = {}): FenceEntry => ({ language, aliases: [], pluginId, pluginName: '', enabled: true, active: true, examples: [{ label: 'Example', code: `${language} example` }], ...extra })
const plugins = [{ id: 'grapher', name: 'Grapher', enabled: true }, { id: 'map', name: 'Map', enabled: true }, { id: 'music', name: 'Music', enabled: false }]
beforeEach(() => { store.files = memoryFiles() })

describe('what the model is told it can write', () => {
  it('keeps the reported fences in cache/fences.json with the owners named, and rewrites it only when they change', async () => {
    expect(await readFences('/realm')).toBeNull()
    const entries = [fence('map', 'map'), fence('grapher', 'grapher', { aliases: ['Graph'] })]
    expect(await updateFences('/realm', { entries }, {} as never, plugins)).toEqual({ changed: true })
    const cached = await readFences('/realm')
    expect(cached!.map(entry => [entry.language, entry.pluginName, entry.aliases])).toEqual([['grapher', 'Grapher', ['graph']], ['map', 'Map', []]])
    expect(await updateFences('/realm', { entries: [...entries].reverse() }, {} as never, plugins)).toEqual({ changed: false })
    expect(await updateFences('/realm', { entries: [fence('map', 'map', { enabled: false })] }, {} as never, plugins)).toEqual({ changed: true })
    await expect(updateFences('/realm', { entries: [{ ...fence('map', 'map'), language: 'bad language' }] })).rejects.toThrow()
  })

  it('treats a missing, unreadable or older cache as none and skips a single bad entry', async () => {
    await store.files.write(fenceCachePath('/realm'), 'not json')
    expect(await readFences('/realm')).toBeNull()
    await store.files.write(fenceCachePath('/realm'), JSON.stringify({ version: 0, entries: [] }))
    expect(await readFences('/realm')).toBeNull()
    await store.files.write(fenceCachePath('/realm'), JSON.stringify({ version: 1, entries: [fence('map', 'map'), { language: 42 }] }))
    expect((await readFences('/realm'))!.map(entry => entry.language)).toEqual(['map'])
    const none = writingSection(null)
    expect(none).toContain('No plugin code blocks are known')
    expect(none).toContain('![[report.pdf#page=3]]')
    expect(none).toContain('[[folder/Note name]]')
  })

  it('offers only fences whose plugin is on, available and still installed, with their own examples', () => {
    const section = writingSection([
      fence('grapher', 'grapher', { pluginName: 'Grapher', examples: [{ label: 'Two curves', code: 'y = sin(x)\ny = x^2 / 4 - 2' }] }),
      fence('map', 'map', { pluginName: 'Map', enabled: false }),
      fence('music', 'music', { pluginName: 'Music' }),
      fence('canvas', 'canvas', { pluginName: 'Canvas', active: false }),
      fence('gone', 'removed-plugin', { pluginName: 'Removed' }),
      fence('mermaid', null, { pluginName: 'Valley' })
    ], { plugins })
    expect(section).toContain('- `grapher` (Grapher)\n\nTwo curves:\n```grapher\ny = sin(x)\ny = x^2 / 4 - 2\n```')
    expect(section).toContain('- `mermaid` (Valley)')
    for (const absent of ['`map`', '`music`', '`canvas`', '`gone`']) expect(section).not.toContain(absent)
    // Without a plugin list every reported fence that is on counts.
    expect(writingSection([fence('gone', 'removed-plugin', { pluginName: 'Removed' })])).toContain('`gone` (Removed)')
  })

  it('does not change between two turns unless the fences or the plugins change, and names the channel fallback', () => {
    const entries = [fence('map', 'map', { pluginName: 'Map' }), fence('grapher', 'grapher', { pluginName: 'Grapher' })]
    const first = writingSection(entries, { plugins }), second = writingSection([...entries].reverse(), { plugins: [...plugins].reverse() })
    expect(second).toBe(first)
    expect(writingSection(entries, { plugins: plugins.map(plugin => plugin.id === 'map' ? { ...plugin, enabled: false } : plugin) })).not.toBe(first)
    expect(writingSection(entries, { channel: 'telegram', plugins })).toContain('This conversation is a Telegram chat')
  })

  it('stays within its size bound: few examples per fence, long examples left out whole, never cut', () => {
    const long = 'x'.repeat(FENCE_LIMITS.exampleChars + 1)
    const entries = Array.from({ length: 60 }, (_, index) => fence(`fence${String(index).padStart(2, '0')}`, null, { pluginName: 'Valley', examples: [{ label: 'Long', code: long }, { label: 'A', code: 'a '.repeat(300) }, { label: 'B', code: 'b '.repeat(300) }, { label: 'C', code: 'c' }] }))
    const section = writingSection(entries)
    expect(section.length).toBeLessThanOrEqual(FENCE_LIMITS.sectionChars)
    expect(section).not.toContain(long)
    expect(section).not.toContain('C:\n')
    expect(section.match(/^- `fence/gm)!.length).toBeLessThanOrEqual(FENCE_LIMITS.promptFences)
  })
})
