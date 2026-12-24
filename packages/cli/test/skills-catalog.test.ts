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
function api(skills: Record<string, unknown> = {}) {
  return fakeFetch([[`GET ${API}/agent-skills/catalog`, { json: catalog }], ...Object.entries(skills).map(([name, json]) => [`GET ${API}/unityAgent/skills/catalog/${name}`, { json }] as [string, { json: unknown }])])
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
    expect(run.json()).toEqual(catalog)
    expect(calls[0]!.headers.authorization).toBeUndefined()
  })

  it('finds by word, by set title and by app', async () => {
    const names = async (...args: string[]) => (await zetta(['skill', 'search', ...args], { fetch: api().fetch })).json().skills.map((s: { name: string }) => s.name)
    expect(await names('outdoors')).toEqual(['water', 'trees'])
    expect(await names('about', 'menus')).toEqual(['menus'])
    expect(await names('--host', 'blender')).toEqual(['sculpt'])
    expect(await names('nothing')).toEqual([])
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
