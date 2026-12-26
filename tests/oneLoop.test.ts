// @vitest-environment node
import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(__dirname, '..')
const sources = (directory: string): string[] => fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
  const name = `${directory}/${entry.name}`
  return entry.isDirectory() ? sources(name) : /\.tsx?$/.test(entry.name) ? [name] : []
})
const files = sources('src').map(name => ({ name, text: fs.readFileSync(path.join(root, name), 'utf8') }))
const using = (pattern: RegExp): string[] => files.filter(file => pattern.test(file.text)).map(file => file.name).sort()

it('has one loop that lets a model act: only it asks for model steps, and only the engine starts it and runs tools', () => {
  expect(using(/\bmodelStep\(/)).toEqual(['src/backend/runtimes/index.ts', 'src/backend/runtimes/model.ts'])
  expect(using(/\brunTurn\(/)).toEqual(['src/backend/engine/service.ts', 'src/backend/runtimes/index.ts'])
  expect(using(/\bnew ToolExecutor\(/)).toEqual(['src/backend/engine/service.ts'])
})

it('keeps the one-shot question without tools', () => {
  expect(using(/\bstreamOnce\(/)).toEqual(['src/index.tsx', 'src/oneShot.ts'])
  const text = files.find(file => file.name === 'src/index.tsx')!.text, start = text.indexOf('await streamOnce(')
  expect(text.slice(start, text.indexOf('if (result.error)', start))).not.toMatch(/\btools\b/)
})
