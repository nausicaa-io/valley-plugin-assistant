// @vitest-environment node
import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

const root = path.resolve(__dirname, '..')
const MiB = 1024 * 1024
// The app locks this package as one gzip archive kept as a plain Git blob. Since the conversation loop runs in the
// backend (20 Nov) nothing native ships, so the whole archive is the plugin's own build and stays under 8 MiB.
const releaseBudget = 8 * MiB

function releaseFiles(): string[] {
  const files: string[] = []
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const name = `${directory}/${entry.name}`
      if (entry.name === '.DS_Store' || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) walk(name)
      else files.push(name)
    }
  }
  walk('runtime')
  return [...['manifest.json', 'config.json', 'icon.svg', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md'].filter(name => fs.existsSync(path.join(root, name))), ...files]
}

it('keeps the release archive within its lock budget and ships no native executable', () => {
  let release = 0
  for (const file of releaseFiles()) {
    const bytes = fs.readFileSync(path.join(root, file))
    expect(bytes.subarray(0, 4).toString('hex'), `${file} is a native executable`).not.toMatch(/^(cffaedfe|cefaedfe|cafebabe|7f454c46)$/)
    release += gzipSync(bytes).length + 512
  }
  expect(release, `release archive ~${(release / MiB).toFixed(1)} MiB`).toBeLessThanOrEqual(releaseBudget)
}, 180000)
