/**
 * Skills from the Skills for Agents catalogue, in a Unity project.
 *
 * They are playbooks for the Zetta 3D agent inside the Unity Editor, not for the agent running this
 * CLI, so they go where the Unity plugin keeps them: Assets/Zetta3D/Skills/<id>/, one folder per skill,
 * in version control with the game. The plugin lists whatever is in that folder.
 *
 * The files come over the network, so they are checked here before anything is written, by the rules
 * the plugin itself applies (SkillTools.cs): plain text only (never a script Unity would compile), a
 * path inside the skill's own folder, and size limits.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { AgentSkillFiles } from '@zetta3d/sdk'
import { cliError } from '../core/errors'

export const UNITY_SKILLS = ['Assets', 'Zetta3D', 'Skills'] as const

const NAME = /^[a-z][a-z0-9_-]{1,47}$/
const FILE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/){0,3}[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.(?:md|txt|json|ya?ml)$/
const MAX_FILE_BYTES = 100_000
const MAX_FILES = 30

const isFolder = (path: string) => existsSync(path) && statSync(path).isDirectory()

/** The Unity project `from` is in, looking upwards; undefined when it is not in one. */
export function findUnityProject(from: string): string | undefined {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (isFolder(join(dir, 'Assets')) && isFolder(join(dir, 'ProjectSettings'))) return dir
    if (dirname(dir) === dir) return undefined
  }
}

const refused = (name: string, why: string) => cliError('BAD_SKILL', `The skill ${name} ${why}. Nothing was installed.`, { skill: name })

/** Throws unless every file of the skill may be written. Returns the files by path, SKILL.md first as sent. */
export function checkedFiles(name: string, skill: AgentSkillFiles | undefined): Map<string, string> {
  if (!NAME.test(name) || skill?.name !== name) throw refused(name, 'did not come back from the catalogue')
  if (!Array.isArray(skill.files) || !skill.files.length || skill.files.length > MAX_FILES) throw refused(name, 'has no files, or too many')
  const files = new Map<string, string>()
  const seen = new Set<string>()
  for (const { path, content } of skill.files) {
    const lower = String(path).toLowerCase()
    if (typeof path !== 'string' || !FILE.test(path) || seen.has(lower) || typeof content !== 'string' || Buffer.byteLength(content) > MAX_FILE_BYTES) {
      throw refused(name, `has a file that will not be written (${String(path).slice(0, 80)})`)
    }
    seen.add(lower)
    files.set(path, content.replaceAll('\r\n', '\n'))
  }
  if (!files.has('SKILL.md') || !files.has('skill.json')) throw refused(name, 'has no SKILL.md or skill.json')
  return files
}

/** The version in an installed skill's skill.json; undefined when the skill is not there. */
export function unitySkillVersion(dir: string): string | null | undefined {
  if (!existsSync(join(dir, 'SKILL.md'))) return undefined
  try {
    const { version } = JSON.parse(readFileSync(join(dir, 'skill.json'), 'utf8')) as { version?: unknown }
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

function filesUnder(dir: string, base = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? filesUnder(path, base) : [relative(base, path).split('\\').join('/')]
  })
}

export interface WrittenSkill {
  dir: string
  result: 'installed' | 'updated' | 'unchanged'
  /** The version that was there before, when there was one. */
  from: string | null
}

/**
 * Writes a checked skill into the project, replacing an installed copy: files the new version no longer
 * has are removed with their .meta. Unity's .meta files of the others stay, so nothing loses its id.
 */
export function writeUnitySkill(project: string, name: string, files: Map<string, string>): WrittenSkill {
  const dir = join(project, ...UNITY_SKILLS, name)
  const before = unitySkillVersion(dir)
  if (before === undefined && existsSync(dir) && (!isFolder(dir) || filesUnder(dir).some((file) => !file.endsWith('.meta')))) {
    throw cliError('SKILL_FOLDER_TAKEN', `${dir} is already there and is not a skill. Move it away first; nothing was installed.`, { skill: name, dir })
  }
  let changed = false
  if (before !== undefined) {
    const keep = new Set([...files.keys()].map((path) => path.toLowerCase()))
    for (const file of filesUnder(dir)) {
      if (keep.has(file.replace(/\.meta$/, '').toLowerCase())) continue
      // A folder's own .meta stays with the folder; Unity removes it when the folder is gone.
      if (file.endsWith('.meta') && isFolder(join(dir, file.slice(0, -5)))) continue
      rmSync(join(dir, file), { force: true })
      changed = true
    }
  }
  for (const [path, content] of files) {
    const full = join(dir, path)
    if (existsSync(full) && readFileSync(full, 'utf8') === content) continue
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
    changed = true
  }
  return { dir, result: before === undefined ? 'installed' : changed ? 'updated' : 'unchanged', from: before ?? null }
}
