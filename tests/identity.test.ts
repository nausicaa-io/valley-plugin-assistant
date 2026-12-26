import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import config from '../config.json'
import manifest from '../manifest.json'
import { noteReference } from '../src/backend/configuration/markdown'
import { ASSISTANT_DATA, DATA_AREA, PLUGIN_ID, presentPath } from '../src/identity'

const sources = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : [])

describe('the plugin id and its data folder', () => {
  it('come from the manifest, and the declarations name the same folder', () => {
    expect(PLUGIN_ID).toBe(manifest.id)
    expect(config.permissions.storage.metadata).toEqual([DATA_AREA])
    const named = JSON.stringify(config).match(/plugins\/data\/[A-Za-z0-9.-]+/g) ?? []
    expect([...new Set(named)]).toEqual([DATA_AREA])
  })

  it('are written down once in the source', () => {
    // src/Page.tsx: one constant that only a test reads.
    const written = sources('src').filter(file => /['"`/]plugins\/data\/[a-z]/.test(readFileSync(file, 'utf8').replace(/^\s*(?:\/\/|\/?\*).*$/gm, ''))).map(file => file.replaceAll('\\', '/'))
    expect(written).toEqual(['src/Page.tsx', 'src/identity.ts'])
  })

  it('reads a reference to the folder of the former id in the present one, and no other plugin’s', () => {
    expect(presentPath('.valley/plugins/data/assistant/chats/a/thread.jsonl')).toBe(`${ASSISTANT_DATA}/chats/a/thread.jsonl`)
    expect(presentPath('.valley/plugins/data/assistant-two/a.md')).toBe('.valley/plugins/data/assistant-two/a.md')
    expect(presentPath('Notes/a.md')).toBe('Notes/a.md')
    expect(noteReference('.valley/plugins/data/assistant/instructions/tone')).toBe(`${ASSISTANT_DATA}/instructions/tone.md`)
    expect(() => noteReference('.valley/plugins/data/mail/a')).toThrow('another plugin')
    expect(() => noteReference('.valley/plugins/data/assistant/../mail/a')).toThrow('another plugin')
  })
})
