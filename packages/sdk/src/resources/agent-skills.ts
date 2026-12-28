import type { Transport } from '../transport'

/** What the catalogue has skills for: the apps, the Z3D engine's games, and any three.js game. */
export type AgentSkillHost = 'unity' | 'z3d' | 'threejs' | 'unreal' | 'blender'

/** A skill in the catalogue, without its files. */
export interface AgentSkill {
  /** Its id: what it is installed by. */
  name: string
  host: AgentSkillHost
  title: string
  author: string
  description: string
  version: string
  /** The id of the set it belongs to, if any. */
  set?: string
}

/** Skills that belong together. */
export interface AgentSkillSet extends Omit<AgentSkill, 'set'> {
  /** The ids of its skills. */
  skills: string[]
}

export interface AgentSkillCatalog {
  skills: AgentSkill[]
  sets: AgentSkillSet[]
}

/** A skill with its files, as text. `path` is relative to the skill's own folder. */
export interface AgentSkillFiles extends Omit<AgentSkill, 'set'> {
  files: Array<{ path: string; content: string }>
}

/**
 * The Skills for Agents catalogue (zetta3d.ai/agent-skills): playbooks for the Zetta 3D agent inside a
 * game engine or 3D app, and for coding agents making a Z3D engine or three.js game. They are kept in
 * the project they are installed into.
 */
export class AgentSkills {
  constructor(private readonly transport: Transport) {}

  /** Every skill and set. Public: no sign-in needed. */
  async catalog(): Promise<AgentSkillCatalog> {
    const result = await this.transport.request<Partial<AgentSkillCatalog>>('GET', '/agent-skills/catalog', { auth: false })
    return { skills: result.skills ?? [], sets: result.sets ?? [] }
  }

  /** One Unity skill with its files. Needs a browser sign-in; an API key is refused. */
  async unitySkill(name: string): Promise<AgentSkillFiles> {
    const { skill } = await this.transport.request<{ skill: AgentSkillFiles }>('GET', `/unityAgent/skills/catalog/${encodeURIComponent(name)}`)
    return skill
  }
}
