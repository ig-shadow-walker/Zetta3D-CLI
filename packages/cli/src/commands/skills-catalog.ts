import type { AgentSkill, AgentSkillCatalog, AgentSkillHost } from '@zetta3d/sdk'
import { resolve } from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../core/define'
import { cliError, usageError } from '../core/errors'
import { checkedFiles, findUnityProject, writeUnitySkill, type WrittenSkill } from '../skill/unity'

/*
 * The website's Skills for Agents page (zetta3d.ai/agent-skills). These are not this CLI's own skill
 * (`skill install`): they are playbooks for the Zetta 3D agent inside an engine. Only the Unity plugin
 * uses them so far, so only Unity skills are added; the others are listed as the page lists them.
 */
const HOSTS = ['unity', 'unreal', 'blender'] as const satisfies readonly AgentSkillHost[]
const HOST_LABEL: Record<AgentSkillHost, string> = { unity: 'Unity', unreal: 'Unreal Engine', blender: 'Blender' }

/** The skills whose id, name, author, description or set has every word searched for, as on the website. */
export function findSkills(catalog: AgentSkillCatalog, words: readonly string[], host?: AgentSkillHost): AgentSkillCatalog {
  const wanted = words.flatMap((word) => word.toLowerCase().split(/\s+/)).filter(Boolean)
  const setOf = (skill: AgentSkill) => catalog.sets.find((set) => set.name === skill.set && set.host === skill.host)
  const skills = catalog.skills.filter((skill) => {
    if (host && skill.host !== host) return false
    const set = setOf(skill)
    const text = `${skill.name} ${skill.title} ${skill.author} ${skill.description} ${set ? `${set.name} ${set.title}` : ''}`.toLowerCase()
    return wanted.every((word) => text.includes(word))
  })
  return { skills, sets: catalog.sets.filter((set) => skills.some((skill) => skill.set === set.name && skill.host === set.host)) }
}

export const skillSearch = defineCommand({
  path: ['skill', 'search'],
  summary: 'List the skills for the Zetta 3D agent inside your engine (Skills for Agents), or search them.',
  description:
    'The same catalogue as zetta3d.ai/agent-skills: playbooks for the Zetta 3D agent in the Unity Editor, some grouped in sets. Add one to a Unity project with `zetta skill add`. For the skill that teaches coding agents this CLI, see `zetta skill install`.',
  kind: 'read',
  auth: false,
  mcp: false,
  positionals: [{ name: 'words', variadic: true }],
  input: z.object({
    words: z.array(z.string()).optional().describe('Words a skill or its set must have, such as vfx.'),
    host: z.enum(HOSTS).optional().describe('Only skills for this app: unity, unreal or blender.'),
  }),
  examples: ['zetta skill search', 'zetta skill search lighting --host unity'],
  async run(ctx, input) {
    return findSkills(await ctx.publicClient().agentSkills.catalog(), input.words ?? [], input.host)
  },
  text: ({ skills, sets }: AgentSkillCatalog) => {
    if (!skills.length) return 'No skill matches.'
    const line = (skill: AgentSkill) => [`  ${skill.name} · v${skill.version} · ${skill.title}`, `      ${skill.description}`]
    const lines: string[] = []
    for (const host of HOSTS) {
      const here = skills.filter((skill) => skill.host === host)
      if (!here.length) continue
      for (const set of sets.filter((s) => s.host === host)) {
        const inSet = here.filter((skill) => skill.set === set.name)
        lines.push(`${HOST_LABEL[host]} · set ${set.name} · ${set.title} (by ${set.author})`, ...inSet.flatMap(line), '')
      }
      const loose = here.filter((skill) => !sets.some((set) => set.host === host && set.name === skill.set))
      if (loose.length) lines.push(HOST_LABEL[host], ...loose.flatMap(line), '')
    }
    return [...lines, 'Add one, or a whole set, to a Unity project: zetta skill add <name>'].join('\n')
  },
})

export interface AddedSkill extends WrittenSkill {
  name: string
  title: string
  version: string
}

export const skillAdd = defineCommand({
  path: ['skill', 'add'],
  summary: 'Add skills from the catalogue to a Unity project, for the Zetta 3D agent in the Unity Editor.',
  description: [
    'Names are skills or whole sets, as `zetta skill search` lists them. Each skill goes to Assets/Zetta3D/Skills/<name>/, where the Zetta 3D plugin finds it; run it again to update.',
    'Files are plain text (Markdown, text, JSON, YAML), checked before anything is written. Only those folders are touched, and an updated skill replaces the copy there, your own edits to it included.',
    'Needs a browser sign-in (`zetta auth login`): an API key cannot read the files.',
  ].join('\n'),
  kind: 'local',
  mcp: false,
  positionals: [{ name: 'names', required: true, variadic: true }],
  input: z.object({
    names: z.array(z.string()).min(1).describe('Skill or set names.'),
    into: z.string().optional().describe('The Unity project (default: the one the current folder is in).'),
  }),
  examples: ['zetta skill add unity3d-vfx', 'zetta skill add majid-manzarpour-game-skills --into ~/Games/Racer'],
  async run(ctx, input) {
    const from = input.into ? resolve(ctx.cwd, input.into) : ctx.cwd
    const project = findUnityProject(from)
    if (!project) {
      throw usageError(
        input.into
          ? `${from} is not a Unity project (no Assets and ProjectSettings folders).`
          : 'This folder is not in a Unity project. Run it inside one, or name it with --into <folder>.',
      )
    }
    const client = await ctx.sessionClient('Adding a skill')
    const catalog = await client.agentSkills.catalog()
    const unity = catalog.skills.filter((skill) => skill.host === 'unity')
    const names = new Set<string>()
    for (const asked of input.names) {
      const set = catalog.sets.find((s) => s.host === 'unity' && s.name === asked)
      if (set) for (const name of set.skills) names.add(name)
      else if (unity.some((skill) => skill.name === asked)) names.add(asked)
      else {
        const other = [...catalog.skills, ...catalog.sets].find((entry) => entry.name === asked)
        if (other) throw usageError(`${asked} is for ${HOST_LABEL[other.host]}, and only Unity skills can be added so far.`)
        throw cliError('SKILL_NOT_FOUND', `There is no Unity skill or set called ${asked}.`, { name: asked })
      }
    }
    // Every file is fetched and checked before the first one is written.
    const fetched = []
    for (const name of names) {
      ctx.out.progress({ stage: 'fetch', message: `Fetching ${name}…` })
      const skill = await client.agentSkills.unitySkill(name)
      fetched.push({ skill, files: checkedFiles(name, skill) })
    }
    const skills: AddedSkill[] = fetched.map(({ skill, files }) => ({
      name: skill.name,
      title: skill.title,
      version: skill.version,
      ...writeUnitySkill(project, skill.name, files),
    }))
    return { project, skills }
  },
  text: ({ project, skills }: { project: string; skills: AddedSkill[] }) => {
    const did = (s: AddedSkill) =>
      s.result === 'installed' ? `Added ${s.name} ${s.version}` : s.result === 'unchanged' ? `Up to date: ${s.name} ${s.version}` : `Updated ${s.name} ${s.from && s.from !== s.version ? `${s.from} → ` : ''}${s.version}`
    return [...skills.map((s) => `${did(s)}: ${s.dir}`), `The Zetta 3D agent in Unity finds ${skills.length === 1 ? 'it' : 'them'} in ${project} by itself.`].join('\n')
  },
})

export const skillCatalogCommands = [skillSearch, skillAdd]
