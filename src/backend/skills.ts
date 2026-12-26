// Adapted from deepseek-harness packages/skill/{skill-filesystem,skill,tool-skill}/src/index.ts @ce7073d (MIT, Copyright (c) 2026 DeepSeek): SKILL.md with YAML frontmatter (kebab-case name, description, optional when-to-use and invocation switches), a nearer source shadowing a bundled skill of the same name, a catalog of names and descriptions for the model, and the body loaded on demand through a `skill` tool or inline when the user invokes `/<name>`, wrapped in a skill-content block naming the skill's folder.
import path from 'path-browserify'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import * as fs from './filesystem'
import { backendApi } from './runtime'
import { configurationPath, relativeAssistantNote } from './configuration/markdown'
import { EVERY_SKILL } from './configuration/schemas'
import type { ConfigurationApi } from './configuration/documents'
import type { SkillEntry } from '../commands/registry'
import realmNotes from '../skills/realm-notes/SKILL.md?raw'
import summarize from '../skills/summarize/SKILL.md?raw'
import write from '../skills/write/SKILL.md?raw'
import research from '../skills/research/SKILL.md?raw'
import review from '../skills/review/SKILL.md?raw'

/** Every size the skills keep to; the catalog stays small enough for the cached prefix of every request. */
export const SKILL_LIMITS = {
  name: 64, description: 280, when: 280, argument: 80,
  /** SKILL.md as a whole (frontmatter and body). */
  fileBytes: 32 * 1024,
  /** One file a skill references, read through the `skill` tool. */
  resourceBytes: 64 * 1024,
  userSkills: 64,
  catalogEntries: 40,
  catalogChars: 6000
} as const

export const BUNDLED_SKILLS: Readonly<Record<string, string>> = { 'realm-notes': realmNotes, summarize, write, research, review }

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const flag = z.union([z.boolean(), z.enum(['true', 'false', 'yes', 'no', 'on', 'off'])]).transform(value => value === true || value === 'true' || value === 'yes' || value === 'on')
const frontmatter = z.object({
  name: z.string().trim().max(SKILL_LIMITS.name).regex(NAME, 'Use lowercase letters, digits and single hyphens for a skill name'),
  description: z.string().trim().min(1).max(SKILL_LIMITS.description),
  when: z.string().trim().max(SKILL_LIMITS.when).optional(),
  whenToUse: z.string().trim().max(SKILL_LIMITS.when).optional(),
  arguments: z.string().trim().max(SKILL_LIMITS.argument).optional(),
  /** What the conversation needs for the skill to be offered: `web` (its model can search the web through core), `project` (a project chat). */
  requires: z.array(z.enum(['web', 'project'])).max(4).default([]),
  'disable-model-invocation': flag.optional(),
  'user-invocable': flag.optional(),
  metadata: z.record(z.unknown()).optional()
}).passthrough()

export interface Skill extends SkillEntry {
  when?: string
  requires: Array<'web' | 'project'>
  /** Listed in the model's catalog and loadable through the `skill` tool. */
  modelInvocable: boolean
  /** Runs as `/<name>` and is listed in the slash menu. */
  userInvocable: boolean
  body: string
  /** Realm-relative folder of a user skill; bundled skills have none (they ship inside the package). */
  folder?: string
  enabled: boolean
  /** A user skill that replaces the bundled skill of the same name. */
  shadows?: boolean
}
export interface SkillIssue { path: string; message: string }

/** Parses one SKILL.md; throws with the reason when it is not a valid skill. */
export function parseSkill(text: string, source: Skill['source'], folderName: string, folder?: string): Skill {
  if (new TextEncoder().encode(text).length > SKILL_LIMITS.fileBytes) throw new Error(`SKILL.md exceeds ${SKILL_LIMITS.fileBytes} bytes`)
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized)
  if (!match) throw new Error('SKILL.md must start with YAML frontmatter between two --- lines')
  const document = parseDocument(match[1], { uniqueKeys: true, strict: true })
  if (document.errors.length) throw new Error(document.errors[0].message)
  const parsed = frontmatter.safeParse(document.toJS({ maxAliasCount: 0 }) ?? {})
  if (!parsed.success) throw new Error(parsed.error.issues.map(issue => `${issue.path.join('.') || 'frontmatter'}: ${issue.message}`).join('; '))
  const value = parsed.data
  if (value.name !== folderName) throw new Error(`The skill's name "${value.name}" must match its folder "${folderName}"`)
  const body = normalized.slice(match[0].length).trim()
  if (!body) throw new Error('SKILL.md has no instructions after its frontmatter')
  const when = value.when ?? value.whenToUse
  return {
    name: value.name, description: value.description.replace(/\s+/g, ' '), ...(when ? { when: when.replace(/\s+/g, ' ') } : {}), ...(value.arguments ? { argument: value.arguments } : {}),
    requires: value.requires, modelInvocable: !value['disable-model-invocation'], userInvocable: value['user-invocable'] ?? true,
    body, source, ...(folder ? { folder } : {}), enabled: true
  }
}

let bundledCache: Skill[] | undefined
/** The skills shipped with the package (`src/skills/<name>/SKILL.md`, copied read-only to `runtime/assets/skills/`). */
export function bundledSkills(): Skill[] {
  bundledCache ??= Object.entries(BUNDLED_SKILLS).map(([name, text]) => parseSkill(text, 'bundled', name)).sort((a, b) => a.name.localeCompare(b.name))
  return bundledCache.map(skill => ({ ...skill }))
}

export const userSkillsFolder = (root: string): string => configurationPath(root, 'skills')
export const userSkillsNote = relativeAssistantNote('skills')

/**
 * Every skill: the bundled set, with a user skill (`skills/<name>/SKILL.md` in the data folder) replacing the bundled one of
 * the same name; `disabled` names are listed but not offered. An invalid user skill is an issue, never a failure of the rest.
 */
export async function listSkills(root: string, disabled: readonly string[] = [], api: ConfigurationApi = backendApi()): Promise<{ skills: Skill[]; issues: SkillIssue[] }> {
  const byName = new Map(bundledSkills().map(skill => [skill.name, skill])), issues: SkillIssue[] = []
  const folder = userSkillsFolder(root)
  let entries: Array<{ name: string; isDirectory(): boolean }> = []
  // A skills folder that cannot be read is reported and leaves the bundled skills working; it never fails a turn.
  try { entries = await fs.readdir(folder, { withFileTypes: true }, api) } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') issues.push({ path: userSkillsNote, message: error instanceof Error ? error.message : String(error) }) }
  for (const entry of entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)).slice(0, SKILL_LIMITS.userSkills)) {
    const relative = `${userSkillsNote}/${entry.name}`, file = path.join(folder, entry.name, 'SKILL.md')
    let text: string
    try { text = await fs.readFile(file, 'utf8', api) } catch (error) { if ((error as { code?: string }).code !== 'ENOENT') issues.push({ path: `${relative}/SKILL.md`, message: error instanceof Error ? error.message : String(error) }); continue }
    try {
      const skill = parseSkill(text, 'user', entry.name, relative)
      byName.set(skill.name, { ...skill, ...(byName.get(skill.name)?.source === 'bundled' ? { shadows: true } : {}) })
    } catch (error) { issues.push({ path: `${relative}/SKILL.md`, message: error instanceof Error ? error.message : String(error) }) }
  }
  const off = new Set(disabled)
  return { skills: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).map(skill => ({ ...skill, enabled: !off.has(EVERY_SKILL) && !off.has(skill.name) })), issues }
}

/** What a conversation has that skills may require. */
export interface SkillContext { web: boolean; project: boolean }
const offered = (skill: Skill, context: SkillContext) => skill.enabled && skill.requires.every(requirement => context[requirement])
/** The skills the model may load this turn (catalog and `skill` tool). */
export const modelSkills = (skills: readonly Skill[], context: SkillContext): Skill[] => skills.filter(skill => skill.modelInvocable && offered(skill, context))
/** The skills the user may run as `/<name>` on this surface. */
export const userSkills = (skills: readonly Skill[], context: SkillContext): Skill[] => skills.filter(skill => skill.userInvocable && offered(skill, context))
export const skillEntry = (skill: Skill): SkillEntry => ({ name: skill.name, description: skill.description, ...(skill.argument ? { argument: skill.argument } : {}), source: skill.source })

const escape = (value: string) => value.replace(/[<>&]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char]!)
/**
 * The catalog section of the system prompt: the same text for the same skills, so it stays in the cached prefix. At most
 * `catalogEntries` skills and `catalogChars` characters; skills that do not fit are named as left out, never cut mid-entry.
 */
export function skillCatalog(skills: readonly Skill[]): string {
  if (!skills.length) return ''
  const head = '## Skills\n\nA skill is a saved set of instructions for one kind of task. When the user names a skill or the task clearly matches one, call the `skill` tool with its exact name before you start, then follow what it returns. A skill the user started with /<name> is already included in their message as a <skill_content> block; do not load it again.\n\n<available_skills>'
  const tail = '</available_skills>'
  const lines: string[] = []
  let size = head.length + tail.length + 2, left = 0
  for (const skill of skills) {
    const line = `- \`${skill.name}\`: ${escape(skill.description)}${skill.when ? ` Use when: ${escape(skill.when)}` : ''}`
    if (lines.length >= SKILL_LIMITS.catalogEntries || size + line.length + 1 > SKILL_LIMITS.catalogChars - 80) { left++; continue }
    lines.push(line); size += line.length + 1
  }
  return [head, ...lines, ...(left ? [`- (${left} more skill${left === 1 ? '' : 's'} not listed; the user can run them with /<name>)`] : []), tail].join('\n')
}

/** A skill's instructions as the model receives them, from the tool or inline after `/<name>`. */
export function skillContent(skill: Skill): string {
  const where = skill.folder ? `Files this skill mentions are in ${skill.folder}/; read one with the skill tool's file parameter (a path relative to that folder) only when you need it.` : 'This skill ships with Assistant and has no files of its own.'
  return `<skill_content name="${skill.name}">\n<skill_resources>${where}</skill_resources>\n<skill_instructions>\n${skill.body}\n</skill_instructions>\n</skill_content>`
}

/** A file inside a user skill's folder, read for the `skill` tool; paths outside the folder are refused. */
export async function readSkillFile(root: string, skill: Skill, file: string, api: ConfigurationApi = backendApi()): Promise<string> {
  if (!skill.folder) throw Object.assign(new Error(`The skill ${skill.name} has no files of its own`), { outcome: 'not-applied' })
  const relative = path.normalize(file.replace(/\\/g, '/')).replace(/^\.\/+/, '')
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw Object.assign(new Error('Use a path inside the skill folder'), { outcome: 'not-applied' })
  const absolute = path.join(userSkillsFolder(root), skill.name, relative)
  const stat = await fs.stat(absolute, api)
  if (stat.size > SKILL_LIMITS.resourceBytes) throw Object.assign(new Error(`${relative} exceeds ${SKILL_LIMITS.resourceBytes} bytes`), { outcome: 'not-applied' })
  return fs.readFile(absolute, 'utf8', api)
}

/** The text a `/<name> input` turn sends: the skill's instructions, then what the user typed after the name. */
export function invokedSkillText(skill: Skill, input: string): string {
  return `${skillContent(skill)}\n\n${input.trim() || `Run the ${skill.name} skill.`}`
}
