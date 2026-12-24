import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeFetch } from './fake-fetch'
import { generation, tokenFor, zetta } from './harness'

/* A dressed character's outfit (how its cloth moves) comes with the model, as `<model>.outfit.json`. */

const API = 'https://api.zetta3d.ai/api'
const env = { ZETTA_TEST_SIGN_IN: tokenFor() }
const config = { format: 'zetta-outfit', version: 1, metersPerUnit: 1, garments: [{ mesh: 'robe', attach: 'cloth' }] }
const temp = () => mkdtempSync(join(tmpdir(), 'zo-'))

function api(outfit: object, feature = 'outfit') {
  return fakeFetch([
    [`GET ${API}/3d/generations/7/download`, { json: { key: 'gen3d/1/7/model.glb', url: 'https://files.example/model.glb', expiresInSeconds: 900 } }],
    [`GET ${API}/3d/generations/7`, { json: { generation: generation(7, 'success', { selectedFeature: feature }), queuePosition: null } }],
    [`GET ${API}/outfits/by-post/7`, outfit],
    ['GET https://files.example/model.glb', { text: 'glTF' }],
  ])
}

describe('downloading a dressed character', () => {
  it('saves its outfit beside the model', async () => {
    const out = temp()
    const run = await zetta(['asset', 'download', '7', '--out', out], { fetch: api({ json: { outfit: { id: 1 }, config } }).fetch, env })
    expect(run.code).toBe(0)
    expect(readdirSync(out).sort()).toEqual(['7-model.glb', '7-model.outfit.json'])
    expect(JSON.parse(readFileSync(join(out, '7-model.outfit.json'), 'utf8'))).toEqual(config)
    expect(run.json().files).toMatchObject([{ format: 'glb' }, { format: 'outfit', path: join(out, '7-model.outfit.json') }])
  })

  it('names it after the file it belongs to when the model gets a -2', async () => {
    const out = temp()
    writeFileSync(join(out, '7-model.glb'), 'mine')
    await zetta(['asset', 'download', '7', '--out', out], { fetch: api({ json: { outfit: { id: 1 }, config } }).fetch, env })
    expect(readdirSync(out).sort()).toEqual(['7-model-2.glb', '7-model-2.outfit.json', '7-model.glb'])
  })

  it('keeps an outfit file that was already there unless --overwrite', async () => {
    const out = temp()
    const file = join(out, '7-model.outfit.json')
    writeFileSync(file, 'mine')
    const kept = await zetta(['asset', 'download', '7', '--out', out], { fetch: api({ json: { outfit: { id: 1 }, config } }).fetch, env })
    expect(kept.code).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe('mine')
    expect(kept.stderr).toContain('--overwrite')
    await zetta(['asset', 'download', '7', '--out', out, '--overwrite'], { fetch: api({ json: { outfit: { id: 1 }, config } }).fetch, env })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(config)
  })

  it('never fails the download: none saved, or a server that cannot say', async () => {
    for (const reply of [{ json: { outfit: null, config: null } }, { status: 404, json: { message: 'Cannot GET' } }]) {
      const out = temp()
      const run = await zetta(['asset', 'download', '7', '--out', out], { fetch: api(reply).fetch, env })
      expect(run.code).toBe(0)
      expect(readdirSync(out)).toEqual(['7-model.glb'])
    }
  })

  it('is not asked for with --primary, or for any other model', async () => {
    const primary = api({ json: { config } })
    expect((await zetta(['asset', 'download', '7', '--primary', '--out', temp()], { fetch: primary.fetch, env })).code).toBe(0)
    const plain = api({ json: { config } }, 'autoRigging')
    expect((await zetta(['asset', 'download', '7', '--out', temp()], { fetch: plain.fetch, env })).code).toBe(0)
    for (const { calls } of [primary, plain]) expect(calls.some((c) => c.url.includes('/outfits/'))).toBe(false)
  })
})
