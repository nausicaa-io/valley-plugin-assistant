import { describe, expect, it, vi, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
const files = vi.hoisted(() => new Map<string, string>())
vi.mock('../src/backend/filesystem', () => {
  const missing = () => Object.assign(new Error('missing'), { code: 'ENOENT' })
  const children = (dir: string) => [...new Set([...files.keys()].filter(key => key.startsWith(`${dir}/`)).map(key => key.slice(dir.length + 1).split('/')[0]))]
  return {
    readdir: async (dir: string) => { const names = children(dir); if (!names.length) throw missing(); return names.map(name => ({ name, isDirectory: () => [...files.keys()].some(key => key.startsWith(`${dir}/${name}/`)), isFile: () => files.has(`${dir}/${name}`) })) },
    readFile: async (file: string) => { if (!files.has(file)) throw missing(); return files.get(file)! },
    stat: async (file: string) => { if (!files.has(file)) throw missing(); return { size: new TextEncoder().encode(files.get(file)!).length } }
  }
})
vi.mock('../src/backend/runtime', () => ({ backendApi: () => ({}), REALM_ROOT: '/realm' }))
import { BUNDLED_SKILLS, SKILL_LIMITS, bundledSkills, invokedSkillText, listSkills, modelSkills, parseSkill, readSkillFile, skillCatalog, skillContent, userSkills, type Skill } from '../src/backend/skills'

const folder = '/realm/.valley/plugins/data/nausicaa.assistant/skills'
const skill = (name: string, extra = '') => `---\nname: ${name}\ndescription: Count ${name} in the survey plots.\n${extra}---\n# ${name}\n\nCount carefully.\n`
beforeEach(() => files.clear())

describe('skills', () => {
  it('ships five bundled skills as real SKILL.md files with the DeepSeek frontmatter', () => {
    expect(Object.keys(BUNDLED_SKILLS).sort()).toEqual(['realm-notes', 'research', 'review', 'summarize', 'write'])
    for (const [name, text] of Object.entries(BUNDLED_SKILLS)) {
      expect(text).toBe(fs.readFileSync(path.join(__dirname, '../src/skills', name, 'SKILL.md'), 'utf8'))
      const parsed = parseSkill(text, 'bundled', name)
      expect(parsed.description.length).toBeGreaterThan(40)
      expect(parsed.when).toBeTruthy()
      expect(parsed.body.length).toBeGreaterThan(1000)
      expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(SKILL_LIMITS.fileBytes)
    }
    const byName = new Map(bundledSkills().map(value => [value.name, value]))
    expect(byName.get('research')!.requires).toEqual(['web'])
    expect(byName.get('review')!.requires).toEqual(['project'])
    expect(byName.get('realm-notes')!.body).toMatch(/full realm-relative path/)
    expect(byName.get('realm-notes')!.body).toMatch(/Never rename, move or delete/)
    expect(byName.get('summarize')!.body).toMatch(/\(p\. 4\)/)
    expect(byName.get('write')!.body).toMatch(/instructions\/realm\.md/)
    expect(byName.get('review')!.body).toMatch(/file\.ext:line/)
  })

  it('refuses invalid SKILL.md files with the reason', () => {
    expect(() => parseSkill('# no frontmatter', 'user', 'moss')).toThrow('frontmatter')
    expect(() => parseSkill(skill('moss'), 'user', 'ferns')).toThrow('must match its folder')
    expect(() => parseSkill('---\nname: moss\n---\nbody', 'user', 'moss')).toThrow('description')
    expect(() => parseSkill(skill('Moss_Count'), 'user', 'Moss_Count')).toThrow('lowercase')
    expect(() => parseSkill('---\nname: moss\ndescription: Count moss.\n---\n', 'user', 'moss')).toThrow('no instructions')
    expect(() => parseSkill(skill('moss') + 'x'.repeat(SKILL_LIMITS.fileBytes), 'user', 'moss')).toThrow('exceeds')
    expect(parseSkill(skill('moss', 'when: A plot needs counting.\narguments: "[plot]"\ndisable-model-invocation: true\n'), 'user', 'moss')).toMatchObject({ when: 'A plot needs counting.', argument: '[plot]', modelInvocable: false, userInvocable: true })
    expect(parseSkill(skill('moss', 'whenToUse: Counting.\nuser-invocable: no\n'), 'user', 'moss')).toMatchObject({ when: 'Counting.', userInvocable: false })
  })

  it('lets a user skill shadow the bundled one of the same name, reports broken ones and lists switched-off skills as off', async () => {
    files.set(`${folder}/summarize/SKILL.md`, skill('summarize'))
    files.set(`${folder}/lichen/SKILL.md`, skill('lichen'))
    files.set(`${folder}/broken/SKILL.md`, '---\nname: broken\n---\nbody')
    files.set(`${folder}/empty/notes.md`, 'not a skill')
    const { skills, issues } = await listSkills('/realm', ['lichen'])
    expect(skills.map(value => [value.name, value.source, value.enabled])).toEqual([['lichen', 'user', false], ['realm-notes', 'bundled', true], ['research', 'bundled', true], ['review', 'bundled', true], ['summarize', 'user', true], ['write', 'bundled', true]])
    expect(skills.find(value => value.name === 'summarize')).toMatchObject({ shadows: true, folder: '.valley/plugins/data/nausicaa.assistant/skills/summarize', description: 'Count summarize in the survey plots.' })
    expect(issues).toEqual([{ path: '.valley/plugins/data/nausicaa.assistant/skills/broken/SKILL.md', message: expect.stringContaining('description') }])
  })

  it('offers a skill only where what it requires is there', async () => {
    const { skills } = await listSkills('/realm')
    const names = (list: Skill[]) => list.map(value => value.name)
    expect(names(modelSkills(skills, { web: false, project: false }))).toEqual(['realm-notes', 'summarize', 'write'])
    expect(names(userSkills(skills, { web: true, project: false }))).toEqual(['realm-notes', 'research', 'summarize', 'write'])
    expect(names(userSkills(skills, { web: false, project: true }))).toEqual(['realm-notes', 'review', 'summarize', 'write'])
  })

  it('keeps the catalog within its bounds and the same for the same skills', () => {
    const many = Array.from({ length: 60 }, (_, index) => ({ ...parseSkill(skill(`plot-${String(index).padStart(2, '0')}`, `when: ${'Counting lichen and moss on survey plots. '.repeat(6).trim()}\n`), 'user', `plot-${String(index).padStart(2, '0')}`) }))
    const catalog = skillCatalog(many)
    expect(catalog.length).toBeLessThanOrEqual(SKILL_LIMITS.catalogChars)
    expect(catalog.match(/^- `/gm)!.length).toBeLessThanOrEqual(SKILL_LIMITS.catalogEntries)
    expect(catalog).toMatch(/more skills not listed/)
    expect(skillCatalog(many)).toBe(catalog)
    expect(skillCatalog([])).toBe('')
    const bundled = skillCatalog(bundledSkills())
    expect(bundled).toContain('- `realm-notes`: Find, create and link notes')
    expect(bundled.length).toBeLessThan(2500)
  })

  it('gives the model the body with its folder, reads only files inside a user skill and runs /<name> with the input', async () => {
    files.set(`${folder}/lichen/SKILL.md`, skill('lichen'))
    files.set(`${folder}/lichen/key.md`, '# Lichen key')
    const { skills } = await listSkills('/realm')
    const lichen = skills.find(value => value.name === 'lichen')!
    expect(skillContent(lichen)).toMatch(/^<skill_content name="lichen">\n<skill_resources>Files this skill mentions are in \.valley\/plugins\/data\/nausicaa\.assistant\/skills\/lichen\/[\s\S]*<skill_instructions>\n# lichen/)
    expect(await readSkillFile('/realm', lichen, 'key.md')).toBe('# Lichen key')
    await expect(readSkillFile('/realm', lichen, '../summarize/SKILL.md')).rejects.toThrow('inside the skill folder')
    await expect(readSkillFile('/realm', skills.find(value => value.name === 'write')!, 'x.md')).rejects.toThrow('no files of its own')
    expect(invokedSkillText(lichen, ' plot 4 ')).toMatch(/<\/skill_content>\n\nplot 4$/)
    expect(invokedSkillText(lichen, '')).toMatch(/Run the lichen skill\.$/)
  })
})
