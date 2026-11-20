import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { migrate } from './migrate-realm-settings.mjs'
const date = new Date('2026-11-13T10:00:00Z')
const settings = (key, value) => `---\nschemaVersion: 1\n# keep me\ninstructions:\n  global: .valley/plugins/data/assistant/instructions/global.md\n  ${key}: ${value}   # trailing\n  external: .valley/plugins/data/assistant/instructions/external.md\nother: ${key}\n---\n\n# Assistant settings\r\nBody with ${key}: x\n`
function fixture(t, { content, files = {} } = {}) {
  const realm = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-realm-migrate-')))
  t.after(() => fs.rmSync(realm, { recursive: true, force: true }))
  const home = path.join(realm, '.valley/plugins/data/assistant')
  fs.mkdirSync(path.join(home, 'instructions'), { recursive: true })
  if (content !== undefined) fs.writeFileSync(path.join(home, 'settings.md'), content, { mode: 0o640 })
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(home, name), body)
  return { realm, home }
}
const OLD = '.valley/plugins/data/assistant/instructions/vault.md', NEW = '.valley/plugins/data/assistant/instructions/realm.md'
test('dry run plans changes and writes nothing', t => {
  const f = fixture(t, { content: settings('vault', OLD), files: { 'instructions/vault.md': 'Work inside' } })
  const result = migrate(f.realm, { date })
  assert.equal(result.code, 0); assert.equal(result.changed, false)
  assert.match(result.lines.join('\n'), /Would change settings\.md/)
  assert.equal(fs.readFileSync(path.join(f.home, 'settings.md'), 'utf8'), settings('vault', OLD))
  assert.equal(fs.existsSync(path.join(f.home, 'instructions/vault.md')), true)
  assert.deepEqual(fs.readdirSync(f.home).sort(), ['instructions', 'settings.md'])
})
test('write renames the key line only, moves the note, backs up and prints undo; second run is a no-op', t => {
  const f = fixture(t, { content: settings('vault', OLD), files: { 'instructions/vault.md': 'Work inside' } })
  const file = path.join(f.home, 'settings.md'), mode = fs.statSync(file).mode
  const result = migrate(f.realm, { write: true, date })
  assert.equal(result.changed, true)
  const expected = settings('vault', OLD).replace(`  vault: ${OLD}   # trailing`, `  realm: ${NEW}   # trailing`)
  assert.equal(fs.readFileSync(file, 'utf8'), expected)
  assert.equal(fs.statSync(file).mode, mode)
  assert.equal(fs.readFileSync(`${file}.pre-realm-20261113`, 'utf8'), settings('vault', OLD))
  assert.equal(fs.readFileSync(path.join(f.home, 'instructions/realm.md'), 'utf8'), 'Work inside')
  assert.equal(fs.existsSync(path.join(f.home, 'instructions/vault.md')), false)
  assert.match(result.lines.join('\n'), /Undo: mv /)
  const again = migrate(f.realm, { write: true, date })
  assert.equal(again.code, 0); assert.equal(again.changed, false); assert.match(again.lines[0], /Nothing to do/)
})
test('custom path stays, README link follows the moved note', t => {
  const f = fixture(t, { content: settings('vault', 'Notes/my-instructions.md'), files: { 'instructions/vault.md': 'x', 'README.md': '# Home\n\n- [Vault work](./instructions/vault.md)\n' } })
  migrate(f.realm, { write: true, date })
  assert.match(fs.readFileSync(path.join(f.home, 'settings.md'), 'utf8'), /^  realm: Notes\/my-instructions\.md {3}# trailing$/m)
  assert.equal(fs.readFileSync(path.join(f.home, 'README.md'), 'utf8'), '# Home\n\n- [Realm work](./instructions/realm.md)\n')
  assert.equal(fs.existsSync(path.join(f.home, 'README.md.pre-realm-20261113')), true)
})
test('both note files present are left alone and reported', t => {
  const f = fixture(t, { content: settings('realm', NEW), files: { 'instructions/vault.md': 'a', 'instructions/realm.md': 'b' } })
  const result = migrate(f.realm, { write: true, date })
  assert.equal(result.changed, false); assert.match(result.lines.join('\n'), /Nothing to do/); assert.match(result.lines.join('\n'), /both/)
  assert.equal(fs.readFileSync(path.join(f.home, 'instructions/vault.md'), 'utf8'), 'a'); assert.equal(fs.readFileSync(path.join(f.home, 'instructions/realm.md'), 'utf8'), 'b')
})
test('refuses when vault and realm keys are both present', t => {
  const content = settings('vault', OLD).replace('  external:', `  realm: ${NEW}\n  external:`)
  const f = fixture(t, { content, files: { 'instructions/vault.md': 'a' } })
  const result = migrate(f.realm, { write: true, date })
  assert.equal(result.code, 1)
  assert.equal(fs.readFileSync(path.join(f.home, 'settings.md'), 'utf8'), content)
  assert.equal(fs.existsSync(path.join(f.home, 'instructions/vault.md')), true)
})
test('a realm without Assistant data exits cleanly', t => {
  const realm = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'assistant-realm-migrate-')))
  t.after(() => fs.rmSync(realm, { recursive: true, force: true }))
  const result = migrate(realm, { write: true, date })
  assert.equal(result.code, 0); assert.match(result.lines[0], /No Assistant data/)
  assert.deepEqual(fs.readdirSync(realm), [])
})
