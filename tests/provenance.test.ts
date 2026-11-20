// @vitest-environment node
import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '..')
const ORIGIN = /^\/\/ Adapted from deepseek-harness (\S+) @ce7073d \(MIT, Copyright \(c\) 2026 DeepSeek\)/

function sources(directory: string): string[] {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const name = `${directory}/${entry.name}`
    return entry.isDirectory() ? sources(name) : /\.tsx?$/.test(entry.name) ? [name] : []
  })
}

it('lists every file adapted from the DeepSeek harness in THIRD_PARTY_NOTICES.md with its origin, and ships the MIT text', () => {
  const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  const adapted = sources('src').flatMap(file => { const match = ORIGIN.exec(fs.readFileSync(path.join(root, file), 'utf8')); return match ? [[file, match[1]]] : [] })
  expect(adapted.length).toBeGreaterThan(0)
  for (const [file, origin] of adapted) expect(notices, file).toContain(`| \`${file}\` | \`${origin}\` |`)
  const listed = [...notices.matchAll(/^\| `(src\/[^`]+)` \|/gm)].map(match => match[1])
  expect(listed.sort()).toEqual(adapted.map(([file]) => file).sort())
  expect(fs.readFileSync(path.join(root, 'licenses/DeepSeek-LICENSE'), 'utf8')).toMatch(/^MIT License\n\nCopyright \(c\) 2026 DeepSeek/)
  expect(fs.readFileSync(path.join(root, 'NOTICE'), 'utf8')).toContain('THIRD_PARTY_NOTICES.md')
})
