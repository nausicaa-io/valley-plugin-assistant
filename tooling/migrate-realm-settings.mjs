import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const DATA = '.valley/plugins/data/assistant'
const OLD_NOTE = `${DATA}/instructions/vault.md`, NEW_NOTE = `${DATA}/instructions/realm.md`
const OLD_LINK = '- [Vault work](./instructions/vault.md)', NEW_LINK = '- [Realm work](./instructions/realm.md)'
const exists = file => { try { fs.lstatSync(file); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const stamp = date => date.toISOString().slice(0, 10).replaceAll('-', '')
function frontmatterKeys(lines) {
  if (!/^---\r?\n?$/.test(lines[0] ?? '')) return null
  let end = lines.findIndex((line, index) => index > 0 && /^---\r?\n?$/.test(line))
  if (end < 0) return null
  let start = lines.findIndex((line, index) => index > 0 && index < end && /^instructions:\s*(#.*)?\r?\n?$/.test(line))
  if (start < 0) return { hits: [] }
  const hits = []
  for (let i = start + 1; i < end; i++) {
    if (/^\S/.test(lines[i])) break
    const match = /^(\s+)(vault|realm)(\s*:\s*)(.*?)(\r?\n?)$/.exec(lines[i])
    if (match) hits.push({ index: i, key: match[2], indent: match[1], colon: match[3], value: match[4], eol: match[5] })
  }
  return { hits }
}
export function migrate(realmPath, { write = false, date = new Date() } = {}) {
  const realm = path.resolve(realmPath), home = path.join(realm, DATA), out = []
  const settingsFile = path.join(home, 'settings.md'), readmeFile = path.join(home, 'README.md')
  const oldNote = path.join(realm, OLD_NOTE), newNote = path.join(realm, NEW_NOTE)
  if (!exists(home)) return { code: 0, changed: false, lines: [`No Assistant data in ${realm} (${DATA} not found). Nothing to do.`] }
  if (fs.lstatSync(home).isSymbolicLink() || !fs.statSync(home).isDirectory()) return { code: 1, changed: false, lines: [`Refusing: ${DATA} is not a plain folder.`] }
  const tag = stamp(date), backups = [], plan = []
  if (exists(settingsFile)) {
    const source = fs.readFileSync(settingsFile, 'utf8'), lines = source.split(/(?<=\n)/), found = frontmatterKeys(lines)
    const hasVault = found?.hits.some(hit => hit.key === 'vault'), hasRealm = found?.hits.some(hit => hit.key === 'realm')
    if (hasVault && hasRealm) return { code: 1, changed: false, lines: ['Refusing: settings.md has both an instructions.vault and an instructions.realm key. Remove one by hand, then run again. Nothing was changed.'] }
    if (hasVault) {
      const hit = found.hits.find(entry => entry.key === 'vault')
      const exact = /^(["']?)(\.valley\/plugins\/data\/assistant\/instructions\/vault\.md)(\1)(\s+#.*)?$/.exec(hit.value)
      const value = exact ? `${exact[1]}${NEW_NOTE}${exact[3]}${exact[4] ?? ''}` : hit.value
      lines[hit.index] = `${hit.indent}realm${hit.colon}${value}${hit.eol}`
      plan.push({ file: settingsFile, content: lines.join(''), say: `settings.md: instructions.vault -> instructions.realm${value === hit.value ? ` (custom path kept: ${hit.value})` : ` (${OLD_NOTE} -> ${NEW_NOTE})`}` })
    }
  }
  if (exists(readmeFile)) {
    const source = fs.readFileSync(readmeFile, 'utf8')
    if (source.includes(OLD_LINK) && (exists(oldNote) && !exists(newNote) || exists(newNote) && plan.length)) plan.push({ file: readmeFile, content: source.replace(OLD_LINK, NEW_LINK), say: 'README.md: link line "Vault work" -> "Realm work" (instructions/realm.md)' })
  }
  const move = exists(oldNote) && !exists(newNote)
  const both = exists(oldNote) && exists(newNote)
  if (move) plan.push({ move: true, say: 'instructions/vault.md renamed to instructions/realm.md (a move; nothing deleted)' })
  if (!plan.length) {
    out.push('Nothing to do: the Assistant data is already migrated.')
    if (both) out.push('Note: both instructions/vault.md and instructions/realm.md exist; both were left untouched.')
    return { code: 0, changed: false, lines: out }
  }
  for (const step of plan) out.push(`${write ? 'Changed' : 'Would change'} ${step.say}`)
  if (both) out.push('Note: both instructions/vault.md and instructions/realm.md exist; both were left untouched.')
  if (!write) { out.push('Dry run: nothing was changed. Add --write to apply.'); return { code: 0, changed: false, lines: out } }
  for (const step of plan) {
    if (step.move) { fs.renameSync(oldNote, newNote); continue }
    const backup = `${step.file}.pre-realm-${tag}`
    if (exists(backup)) throw new Error(`Backup already exists: ${backup}`)
  }
  for (const step of plan) {
    if (step.move) continue
    const backup = `${step.file}.pre-realm-${tag}`
    fs.copyFileSync(step.file, backup, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(backup, fs.statSync(step.file).mode)
    fs.writeFileSync(step.file, step.content)
    backups.push([step.file, backup])
  }
  for (const [file, backup] of backups) out.push(`Backup: ${backup}`, `Undo: mv '${backup}' '${file}'`)
  if (plan.some(step => step.move)) out.push(`Undo: mv '${newNote}' '${oldNote}'`)
  return { code: 0, changed: true, lines: out }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), write = args.includes('--write'), rest = args.filter(arg => arg !== '--write')
  if (rest.length !== 1 || rest[0].startsWith('-')) { console.error('Usage: node tooling/migrate-realm-settings.mjs <realm-path> [--write]'); process.exit(2) }
  try {
    const result = migrate(rest[0], { write })
    for (const line of result.lines) (result.code ? console.error : console.log)(line)
    process.exit(result.code)
  } catch (error) { console.error(error.message); process.exit(1) }
}
