import { describe, expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import config from '../config.json'

const root = path.join(__dirname, '../src/backend')
const sources = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(path.join(dir, entry.name)) : /\.tsx?$/.test(entry.name) ? [path.join(dir, entry.name)] : [])

/**
 * The backend starts on use (L1, 18 Nov) and is resident only while a channel is on or a turn runs: every timer it starts
 * says, in a `valley-plugin:` comment on the line before, what kind it is and how long it lives, so a timer that would keep
 * a sleeping backend busy is visible in review (the host's plugin check refuses an unmarked repeating timer).
 */
describe('backend lifetime', () => {
  it('marks every timer of the backend with its lifetime', () => {
    const unmarked: string[] = [], marked: string[] = []
    for (const file of sources(root)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n')
      lines.forEach((line, index) => {
        if (!/\bset(?:Timeout|Interval)\(/.test(line) || /^\s*(?:\/\/|\*)/.test(line)) return
        const mark = /\/\/ valley-plugin: (interval|timeout)\b\s*(.{12,})/.exec(lines[index - 1] ?? '')
        const where = `${path.relative(root, file)}:${index + 1}`
        if (!mark || (/setInterval\(/.test(line) && mark[1] !== 'interval')) unmarked.push(where); else marked.push(where)
      })
    }
    expect(unmarked).toEqual([])
    expect(marked.length).toBeGreaterThanOrEqual(14)
  })

  it('declares a backend started by its capabilities, stopped after ten idle minutes, never at launch', () => {
    const activation = (config as { runtime: { activation: { backend: string[]; idle: { stopAfterMs: number } } } }).runtime.activation
    expect(activation.backend).toEqual(['capability'])
    expect(activation.idle.stopAfterMs).toBe(600_000)
    expect(activation.backend).not.toContain('startup')
    expect(activation.backend).not.toContain('background')
  })

  it('declares a wake for the one dataset it writes, so using the chat search cache never keeps the backend resident', async () => {
    // Every dataset request subscribes the backend to that dataset; the host keeps a backend with a subscription but no
    // matching wake running ("subscribes to datasets without wake.datasets", live test of 21 Nov).
    const { validatePluginRuntimeActivation } = await import('@valley/plugin-sdk/pluginRuntime')
    const declared = config as unknown as { datasets: Array<{ id: string }>; runtime: { activation: { wake?: { datasets?: string[] } } } }
    // The other eight are Assistant 2.x's: only its import reads them, at start, and nothing ever writes them, so they need no wake.
    expect(declared.datasets.map(dataset => dataset.id).sort()).toEqual(['attachment_refs', 'attachments', 'chat_cleanup', 'chat_search', 'conversation_deletions', 'inbound_receipts', 'projects', 'session_messages', 'sessions'])
    expect(declared.runtime.activation.wake).toEqual({ datasets: ['chat_search'] })
    expect(validatePluginRuntimeActivation(declared.runtime.activation)).toBe(true)
    const used = sources(root).filter(file => !file.endsWith('import21.ts')).flatMap(file => [...fs.readFileSync(file, 'utf8').matchAll(/api\.data\.dataset(?:<[^>]*>)?\(\s*'([a-z_]+)'/g)].map(match => match[1]))
    expect([...new Set(used)]).toEqual(['chat_search'])
  })

  it('holds the keep-alive only for an enabled channel or a running turn', () => {
    const index = fs.readFileSync(path.join(root, 'index.ts'), 'utf8')
    expect(index).toMatch(/const reason = enabledChannels \? 'Messaging channel on' : \[\.\.\.pending\.values\(\)\]\.some\(entry => entry\.turn\) \? 'Assistant turn running' : null/)
    // Nothing in the start path calls the keep-alive itself, and the UI's slash menu and fence report reach the backend only from a mounted chat.
    expect(index.match(/lifecycle\.keepAlive\(/g)).toHaveLength(1)
    const ui = fs.readFileSync(path.join(__dirname, '../src/index.tsx'), 'utf8')
    expect(ui).not.toMatch(/fences\.update|commands\.menu|skills\.list/)
  })
})
