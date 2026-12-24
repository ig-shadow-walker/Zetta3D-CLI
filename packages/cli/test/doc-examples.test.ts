import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMANDS } from '../src/commands'
import { AGENT_GUIDE } from '../src/guide'
import { fakeFetch } from './fake-fetch'
import { generation, tokenFor, zetta } from './harness'

/*
 * Every `zetta generate` and `zetta refine` example in the README, the docs, the agent guide and --help
 * must still build a job: engines change what they take, and an example nobody runs goes stale.
 */

const ROOT = join(import.meta.dirname, '..', '..', '..')
const API = 'https://api.zetta3d.ai/api'
const env = { ZETTA_TEST_SIGN_IN: tokenFor() }
const entitlements = { plan: 'studio', entitlements: { maxMultiViewImages: 4, allowsLowPoly: true, allowsQuadMesh: true, allowsCustomFaceCount: true, maxFaceCount: 5_000_000, allowsZettaN25: true, allowsZettaNp1: true, allowsPostProcess: true, allowsPrivateGenerations: true, allowsSplat: true, maxConcurrentJobs: 3 } }
const picture = { images: [{ url: 'https://files.example/a.png', contentType: 'image/png' }] }

/** The command in a line of docs, without its comment, pipe or shell variables; undefined for a placeholder. */
function commandIn(line: string): string | undefined {
  const found = /^\s*(?:\w+=\$\()?(zetta (?:generate|refine) .*)$/.exec(line)?.[1]
  if (!found || found.includes('`') || /<[^>]+>/.test(found)) return undefined
  return found.replace(/\s+#.*$/, '').replace(/\s*[|;].*$/, '').replace(/\)$/, '').replace(/"?\$\w+"?/g, '7').trim()
}

const pages = ['README.md', ...readdirSync(join(ROOT, 'docs')).filter((file) => file.endsWith('.md') && file !== 'COMMANDS.md').map((file) => `docs/${file}`)]
const examples = new Map<string, string>()
const collect = (where: string, text: string) => {
  for (const line of text.split('\n')) {
    const command = commandIn(line)
    if (command && !examples.has(command)) examples.set(command, where)
  }
}
for (const page of pages) collect(page, readFileSync(join(ROOT, page), 'utf8'))
collect('zetta guide', AGENT_GUIDE)
for (const command of COMMANDS) collect(`zetta ${command.path.join(' ')} --help`, (command.examples ?? []).join('\n'))

/** The local files an example names, so that only its options can be wrong. */
function makeFiles(cwd: string, args: string[]): void {
  const png = new Uint8Array(64)
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(png.buffer).setUint32(16, 512)
  new DataView(png.buffer).setUint32(20, 512)
  for (const value of args.map((arg) => arg.split('=').at(-1)!)) {
    if (/^https?:/.test(value) || !/\.(png|jpe?g|webp|glb)$/i.test(value)) continue
    mkdirSync(dirname(join(cwd, value)), { recursive: true })
    writeFileSync(join(cwd, value), value.endsWith('.glb') ? new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]) : png)
  }
}

describe('the documented examples', () => {
  it('are found', () => expect(examples.size).toBeGreaterThan(40))

  it.each([...examples])('%s (%s)', async (command) => {
    const args = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!).slice(1)
    const cwd = mkdtempSync(join(tmpdir(), 'zdoc-'))
    makeFiles(cwd, args)
    const { fetch } = fakeFetch([
      [`GET ${API}/3d/entitlements`, { json: entitlements }],
      [/^GET .*\/3d\/generations\/\d+$/, { json: { generation: generation(7, 'success', { selectedFeature: 'autoRigging', rig: { type: 'biped', blocked: null } }), queuePosition: null } }],
      [`POST ${API}/3d/quote`, { json: { credits: 50, lines: [] } }],
      [`GET ${API}/2d`, { json: { items: [77, 812].map((id) => ({ id, ...picture })), total: 2, pageSize: 100 } }],
    ])
    const run = await zetta([...args.filter((arg) => arg !== '--dry-run'), '--dry-run'], { fetch, cwd, env })
    expect(run.code, run.stderr).toBe(0)
  })
})
