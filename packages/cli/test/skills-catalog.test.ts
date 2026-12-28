import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeFetch } from './fake-fetch'
import { tokenFor, zetta } from './harness'

/* The Skills for Agents catalogue: playbooks for the Zetta 3D agent inside Unity. */

const API = 'https://api.zetta3d.ai/api'
const env = { ZETTA_TEST_SIGN_IN: tokenFor() }
const entry = (name: string, extra: object = {}) => ({ name, host: 'unity', title: name.toUpperCase(), author: 'A', description: `About ${name}.`, version: '1.0.0', ...extra })
const catalog = {
  skills: [entry('water', { set: 'nature' }), entry('trees', { set: 'nature' }), entry('menus'), entry('sculpt', { host: 'blender' })],
  sets: [{ ...entry('nature', { title: 'Outdoors' }), skills: ['water', 'trees'] }],
}
const files = (name: string, version = '1.0.0', extra: Array<{ path: string; content: string }> = []) => ({
  skill: { ...entry(name, { version }), files: [{ path: 'SKILL.md', content: `# ${name} ${version}\r\n` }, { path: 'skill.json', content: JSON.stringify({ name, version }) }, ...extra] },
})
/** The repository's two folders for z3d, one skill in both, and a skill for any three.js game. */
const games = {
  skills: [
    ...catalog.skills,
    entry('z3d-physics', { host: 'z3d', set: 'z3d-engine' }),
    entry('z3d-prop', { host: 'z3d', set: 'z3d-art' }),
    entry('z3d-prop', { host: 'threejs', set: 'z3d-art' }),
    entry('z3d-cloth', { host: 'threejs', set: 'z3d-threejs-engine' }),
    entry('threejs-vfx', { host: 'threejs', set: 'nature' }),
  ],
  sets: [
    ...catalog.sets,
    { ...entry('nature', { host: 'threejs' }), skills: ['threejs-vfx'] },
    { ...entry('z3d-art', { host: 'threejs' }), skills: ['z3d-prop'] },
    { ...entry('z3d-threejs-engine', { host: 'threejs' }), skills: ['z3d-cloth'] },
    { ...entry('z3d-engine', { host: 'z3d' }), skills: ['z3d-physics'] },
    { ...entry('z3d-art', { host: 'z3d' }), skills: ['z3d-prop'] },
  ],
}
const THREE = 'npx skills add https://github.com/ig-shadow-walker/agentSkils/tree/main/threejs'
function api(skills: Record<string, unknown> = {}, all: object = catalog) {
  return fakeFetch([[`GET ${API}/agent-skills/catalog`, { json: all }], ...Object.entries(skills).map(([name, json]) => [`GET ${API}/unityAgent/skills/catalog/${name}`, { json }] as [string, { json: unknown }])])
}
function unityProject(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'zu-')))
  mkdirSync(join(dir, 'Assets', 'Scenes'), { recursive: true })
  mkdirSync(join(dir, 'ProjectSettings'))
  return dir
}
const folder = (project: string, name: string) => join(project, 'Assets', 'Zetta3D', 'Skills', name)

describe('zetta skill search', () => {
  it('lists the public catalogue without a sign-in', async () => {
    const { fetch, calls } = api()
    const run = await zetta(['skill', 'search'], { fetch })
    expect(run.code).toBe(0)
    const added = (one: { name: string; host: string }) => ({ ...one, add: one.host === 'unity' ? `zetta skill add ${one.name}` : null })
    expect(run.json()).toEqual({ skills: catalog.skills.map(added), sets: catalog.sets.map(added) })
    expect(calls[0]!.headers.authorization).toBeUndefined()
  })

  it('finds by word, by set title and by app', async () => {
    const names = async (...args: string[]) => (await zetta(['skill', 'search', ...args], { fetch: api().fetch })).json().skills.map((s: { name: string }) => s.name)
    expect(await names('outdoors')).toEqual(['water', 'trees'])
    expect(await names('about', 'menus')).toEqual(['menus'])
    expect(await names('--host', 'blender')).toEqual(['sculpt'])
    expect(await names('nothing')).toEqual([])
  })

  it('shows the z3d and three.js skills as the website does, each once, with the command that adds it', async () => {
    const search = async (...args: string[]) => (await zetta(['skill', 'search', ...args], { fetch: api({}, games).fetch })).json()
    const adds = (list: Array<{ name: string; add: string | null }>) => list.map((one) => [one.name, one.add])
    const z3d = await search('--host', 'z3d')
    expect(adds(z3d.skills)).toEqual([['z3d-physics', null], ['z3d-prop', 'z3d skills add z3d-prop'], ['z3d-cloth', null]])
    expect(adds(z3d.sets)).toEqual([['z3d-engine', null], ['z3d-art', 'z3d skills add z3d-art'], ['z3d-threejs-engine', null]])
    const three = await search('--host', 'threejs')
    expect(adds(three.skills)).toEqual([['threejs-vfx', `${THREE}/nature/threejs-vfx`]])
    expect(adds(three.sets)).toEqual([['nature', `${THREE}/nature`]])
  })

  it('prints every kind of skill, not only the ones it can add', async () => {
    const run = await zetta(['skill', 'search', '--output', 'text'], { fetch: api({}, games).fetch })
    for (const part of ['Unity. Add one', 'Z3D Engine. Add one', 'three.js. For any', 'Set z3d-engine · Z3D-ENGINE (by A) · in every z3d game already', `      ${THREE}/nature\n`, 'threejs-vfx · v1.0.0', 'sculpt · v1.0.0']) {
      expect(run.stdout, part).toContain(part)
    }
  })
})

describe('zetta skill add', () => {
  it('adds a whole set to the project the folder is in', async () => {
    const project = unityProject()
    const run = await zetta(['skill', 'add', 'nature'], { fetch: api({ water: files('water'), trees: files('trees') }).fetch, env, cwd: join(project, 'Assets', 'Scenes') })
    expect(run.code).toBe(0)
    expect(run.json()).toMatchObject({ project, skills: [{ name: 'water', result: 'installed', from: null }, { name: 'trees', result: 'installed' }] })
    expect(readFileSync(join(folder(project, 'water'), 'SKILL.md'), 'utf8')).toBe('# water 1.0.0\n')
  })

  it('updates: old files go with their .meta, other .meta files stay', async () => {
    const project = unityProject()
    const add = (json: unknown) => zetta(['skill', 'add', 'menus', '--into', project], { fetch: api({ menus: json }).fetch, env })
    await add(files('menus', '1.0.0', [{ path: 'references/old.md', content: 'old' }, { path: 'references/kept.md', content: 'kept' }]))
    const dir = folder(project, 'menus')
    for (const meta of ['SKILL.md.meta', 'references.meta', 'references/old.md.meta', 'references/kept.md.meta']) writeFileSync(join(dir, meta), 'guid')
    const run = await add(files('menus', '1.1.0', [{ path: 'references/kept.md', content: 'kept' }]))
    expect(run.json().skills[0]).toMatchObject({ result: 'updated', from: '1.0.0', version: '1.1.0' })
    expect(readdirSync(dir).sort()).toEqual(['SKILL.md', 'SKILL.md.meta', 'references', 'references.meta', 'skill.json'])
    expect(readdirSync(join(dir, 'references')).sort()).toEqual(['kept.md', 'kept.md.meta'])
    expect((await add(files('menus', '1.1.0', [{ path: 'references/kept.md', content: 'kept' }]))).json().skills[0].result).toBe('unchanged')
  })

  it('writes nothing when any file of any skill is not allowed', async () => {
    for (const bad of ['../../Editor/Evil.md', 'Evil.cs', '/tmp/evil.md', '.hidden/a.md', 'a/b/c/d/e.md', 'skill.MD']) {
      const project = unityProject()
      const run = await zetta(['skill', 'add', 'nature', '--into', project], { fetch: api({ water: files('water'), trees: files('trees', '1.0.0', [{ path: bad, content: 'x' }]) }).fetch, env })
      expect(run.code, bad).not.toBe(0)
      expect(run.errorJson().error.code).toBe('BAD_SKILL')
      expect(existsSync(join(project, 'Assets', 'Zetta3D'))).toBe(false)
    }
  })

  it('leaves a folder that is not a skill alone (exit 7)', async () => {
    const project = unityProject()
    mkdirSync(folder(project, 'menus'), { recursive: true })
    writeFileSync(join(folder(project, 'menus'), 'notes.txt'), 'mine')
    const run = await zetta(['skill', 'add', 'menus', '--into', project], { fetch: api({ menus: files('menus') }).fetch, env })
    expect(run.code).toBe(7)
    expect(readdirSync(folder(project, 'menus'))).toEqual(['notes.txt'])
  })

  it('gives the command for a skill it does not add itself', async () => {
    const project = unityProject()
    const refused = async (name: string) => {
      const run = await zetta(['skill', 'add', name, '--into', project], { fetch: api({}, games).fetch, env })
      expect(run.code).toBe(2)
      return run.errorJson().error.message
    }
    expect(await refused('z3d-prop')).toContain('run: z3d skills add z3d-prop')
    expect(await refused('threejs-vfx')).toContain(`run: ${THREE}/nature/threejs-vfx`)
    expect(await refused('z3d-physics')).toContain('comes with z3d')
    expect(await refused('sculpt')).toContain("can't be added yet")
  })

  it('says what is wrong: no project, an unknown name, another app, an API key', async () => {
    const project = unityProject()
    const code = async (args: string[], extra: object = {}) => {
      const run = await zetta(['skill', 'add', ...args], { fetch: api().fetch, env, ...extra })
      return [run.code, run.errorJson().error.code]
    }
    expect(await code(['menus'], { cwd: mkdtempSync(join(tmpdir(), 'zn-')) })).toEqual([2, 'USAGE'])
    expect(await code(['nope', '--into', project])).toEqual([6, 'SKILL_NOT_FOUND'])
    expect(await code(['sculpt', '--into', project])).toEqual([2, 'USAGE'])
    expect(await code(['menus', '--into', project], { env: { ZETTA_API_KEY: `zk_live_${'a'.repeat(43)}` } })).toEqual([3, 'API_KEY_NOT_ALLOWED'])
  })
})
