import type { AgentSkill, AgentSkillCatalog, AgentSkillHost, AgentSkillSet } from '@zetta3d/sdk'
import { resolve } from 'node:path'
import { z } from 'zod'
import { defineCommand } from '../core/define'
import { cliError, usageError } from '../core/errors'
import { checkedFiles, findUnityProject, writeUnitySkill, type WrittenSkill } from '../skill/unity'

/*
 * The website's Skills for Agents page (zetta3d.ai/agent-skills). These are not this CLI's own skill
 * (`skill install`): they are playbooks for the Zetta 3D agent inside an engine, or for a coding agent
 * making a game. `skill add` writes the Unity ones, which only the plugin uses. The others have their own
 * installers (`z3d skills add`, `npx skills add`), so search gives the command for each.
 */
const HOSTS = ['unity', 'z3d', 'threejs', 'unreal', 'blender'] as const satisfies readonly AgentSkillHost[]
const HOST_LABEL: Record<AgentSkillHost, string> = { unity: 'Unity', z3d: 'Z3D Engine', threejs: 'three.js', unreal: 'Unreal Engine', blender: 'Blender' }
const HOST_NOTE: Record<AgentSkillHost, string> = {
  unity: 'Add one, or a whole set, to a Unity project: zetta skill add <name>',
  z3d: 'Add one, or a whole set, in the game’s folder: z3d skills add <name>',
  threejs: 'For any three.js game and coding agent. Run a skill’s command in the game’s folder.',
  unreal: 'Can’t be added yet.',
  blender: 'Can’t be added yet.',
}

/** z3d's own skills: every game made with it has them already, and `z3d skills add` refuses them. */
const Z3D_OWN_SETS: ReadonlySet<string> = new Set(['z3d-engine', 'z3d-threejs-engine'])
/** The public skills repository's three.js folder, as `npx skills add` takes it. */
const THREE_FOLDER = 'https://github.com/ig-shadow-walker/agentSkils/tree/main/threejs'

/** A catalogue entry with the command that adds it; null when z3d has it already, or nothing adds it yet. */
type Addable<T> = T & { add: string | null }
export interface FoundSkills {
  skills: Array<Addable<AgentSkill>>
  sets: Array<Addable<AgentSkillSet>>
}

function addCommand({ host, name, set }: { host: AgentSkillHost; name: string; set?: string }): string | null {
  if (host === 'unity') return `zetta skill add ${name}`
  if (host === 'z3d') return Z3D_OWN_SETS.has(set ?? name) ? null : `z3d skills add ${name}`
  if (host === 'threejs') return `npx skills add ${THREE_FOLDER}/${set ? `${set}/` : ''}${name}`
  return null
}

/** A skill or set in the catalogue's `threejs` folder that z3d installs: they are all named `z3d-…`. */
const z3dThree = ({ host, name }: { host: AgentSkillHost; name: string }) => host === 'threejs' && name.startsWith('z3d-')

/**
 * The catalogue as the website shows it: the `threejs` folder's z3d skills go under Z3D Engine, after its
 * own, and one that is in both folders is listed once.
 */
export function underZ3d({ skills, sets }: AgentSkillCatalog): AgentSkillCatalog {
  const native = new Set(skills.filter((skill) => skill.host === 'z3d').map((skill) => skill.name))
  const grouped: AgentSkillSet[] = []
  for (const set of [...sets.filter((s) => !z3dThree(s)), ...sets.filter(z3dThree)]) {
    if (!z3dThree(set)) {
      grouped.push({ ...set, skills: [...set.skills] })
      continue
    }
    const own = set.skills.filter((name) => !native.has(name))
    const same = grouped.find((entry) => entry.host === 'z3d' && entry.name === set.name)
    if (same) same.skills.push(...own)
    else if (own.length) grouped.push({ ...set, host: 'z3d', skills: own })
  }
  return {
    skills: skills.filter((skill) => !z3dThree(skill) || !native.has(skill.name)).map((skill) => (z3dThree(skill) ? { ...skill, host: 'z3d' } : skill)),
    sets: grouped,
  }
}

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
  summary: 'List the skills for agents that make games (Skills for Agents): Unity, Z3D Engine and three.js. Or search them.',
  description:
    'The same catalogue as zetta3d.ai/agent-skills: playbooks for the Zetta 3D agent in the Unity Editor, and for coding agents making a Z3D Engine or three.js game. Some are grouped in sets. Each skill and set comes with the command that adds it (`add`; null when z3d has it already, or nothing adds it yet). For the skill that teaches coding agents this CLI, see `zetta skill install`.',
  kind: 'read',
  auth: false,
  mcp: false,
  positionals: [{ name: 'words', variadic: true }],
  input: z.object({
    words: z.array(z.string()).optional().describe('Words a skill or its set must have, such as vfx.'),
    host: z.enum(HOSTS).optional().describe('Only skills for this: unity, z3d (Z3D Engine games), threejs (any three.js game), unreal or blender.'),
  }),
  examples: ['zetta skill search', 'zetta skill search lighting --host unity', 'zetta skill search --host threejs'],
  async run(ctx, input): Promise<FoundSkills> {
    const { skills, sets } = findSkills(underZ3d(await ctx.publicClient().agentSkills.catalog()), input.words ?? [], input.host)
    return { skills: skills.map((skill) => ({ ...skill, add: addCommand(skill) })), sets: sets.map((set) => ({ ...set, add: addCommand(set) })) }
  },
  text: ({ skills, sets }: FoundSkills) => {
    if (!skills.length) return 'No skill matches.'
    const lines: string[] = []
    for (const host of HOSTS) {
      const here = skills.filter((skill) => skill.host === host)
      if (!here.length) continue
      // Unity and z3d take a name; a three.js command has a path in it, so it is written out.
      const how = (entry: { add: string | null }) => (host === 'threejs' && entry.add ? [`      ${entry.add}`] : [])
      const line = (skill: Addable<AgentSkill>) => [`  ${skill.name} · v${skill.version} · ${skill.title}`, `      ${skill.description}`]
      lines.push(`${HOST_LABEL[host]}. ${HOST_NOTE[host]}`, '')
      for (const set of sets.filter((s) => s.host === host)) {
        const own = host === 'z3d' && !set.add ? ' · in every z3d game already' : ''
        lines.push(`Set ${set.name} · ${set.title} (by ${set.author})${own}`, ...how(set), ...here.filter((skill) => skill.set === set.name).flatMap(line), '')
      }
      const loose = here.filter((skill) => !sets.some((set) => set.host === host && set.name === skill.set))
      if (loose.length) lines.push(...loose.flatMap((skill) => [...line(skill), ...how(skill)]), '')
    }
    return lines.join('\n').trimEnd()
  },
})

export interface AddedSkill extends WrittenSkill {
  name: string
  title: string
  version: string
}

export const skillAdd = defineCommand({
  path: ['skill', 'add'],
  summary: 'Add Unity skills from the catalogue to a Unity project, for the Zetta 3D agent in the Unity Editor.',
  description: [
    'Names are Unity skills or whole sets, as `zetta skill search --host unity` lists them. Each skill goes to Assets/Zetta3D/Skills/<name>/, where the Zetta 3D plugin finds it; run it again to update.',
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
    const catalog = underZ3d(await client.agentSkills.catalog())
    const unity = catalog.skills.filter((skill) => skill.host === 'unity')
    const names = new Set<string>()
    for (const asked of input.names) {
      const set = catalog.sets.find((s) => s.host === 'unity' && s.name === asked)
      if (set) for (const name of set.skills) names.add(name)
      else if (unity.some((skill) => skill.name === asked)) names.add(asked)
      else {
        const other = [...catalog.skills, ...catalog.sets].find((entry) => entry.name === asked)
        if (other) {
          const add = addCommand(other)
          const label = HOST_LABEL[other.host] ?? other.host
          throw usageError(
            add
              ? `${asked} is a ${label} skill, which \`zetta skill add\` does not add. In the game's folder, run: ${add}`
              : other.host === 'z3d'
                ? `${asked} comes with z3d: every game made with it has it already.`
                : `${asked} is for ${label}, and can't be added yet.`,
            add ? { add } : {},
          )
        }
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
