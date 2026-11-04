// @vitest-environment node
import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

const root = path.resolve(__dirname, '..')
const MiB = 1024 * 1024
// The app locks this package as one gzip archive kept as a plain Git blob; GitHub refuses a file above 100 MiB and the app's lock stops Assistant at 90 MiB.
const releaseBudget = 90 * MiB
// The two Node runtimes of the DeepSeek harness are ~78 MiB of the archive and change only with a Node update; the plugin's own build is the part that grows.
const ownBudget = 8 * MiB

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
  return [...['manifest.json', 'config.json', 'icon.svg', 'LICENSE', 'NOTICE'].filter(name => fs.existsSync(path.join(root, name))), ...files]
}

it('keeps the release archive within its lock budget', () => {
  const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')) as { permissions?: { process?: { runtimes?: Array<{ executable: string; artifacts: Array<{ path: string }> }> } } }
  const native = new Set((config.permissions?.process?.runtimes ?? []).flatMap(runtime => [runtime.executable, ...runtime.artifacts.map(artifact => artifact.path)]))
  let release = 0, own = 0
  for (const file of releaseFiles()) {
    const bytes = gzipSync(fs.readFileSync(path.join(root, file))).length + 512
    release += bytes
    if (!native.has(file)) own += bytes
  }
  expect(release, `release archive ~${(release / MiB).toFixed(1)} MiB`).toBeLessThanOrEqual(releaseBudget)
  expect(own, `plugin build ~${(own / MiB).toFixed(1)} MiB`).toBeLessThanOrEqual(ownBudget)
}, 180000)
