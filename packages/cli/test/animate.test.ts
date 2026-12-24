import { describe, expect, it } from 'vitest'
import { timesQuote } from '../src/core/jobs'
import { fakeFetch } from './fake-fetch'
import { generation, tokenFor, zetta } from './harness'

/* 3D Animation (2026-12-11 on the website): clips put on an Auto Rig model, charged once per clip. */

const API = 'https://api.zetta3d.ai/api'
const env = { ZETTA_TEST_SIGN_IN: tokenFor() }
const entitlements = { plan: 'creator', entitlements: { maxMultiViewImages: 4, allowsLowPoly: true, allowsQuadMesh: true, allowsCustomFaceCount: true, maxFaceCount: 2_000_000, allowsZettaN25: true, allowsZettaNp1: true, allowsPostProcess: true, allowsPrivateGenerations: true, allowsSplat: true, maxConcurrentJobs: 3 } }

function api(source: Record<string, unknown>) {
  return fakeFetch([
    [`GET ${API}/3d/entitlements`, { json: entitlements }],
    [`GET ${API}/3d/generations/7`, { json: { generation: generation(7, 'success', { selectedFeature: 'autoRigging', ...source }), queuePosition: null } }],
    [`POST ${API}/3d/quote`, { json: { credits: 17, lines: [{ code: 'animation_retarget', label: '3D Animation', credits: 17 }] } }],
    [`POST ${API}/3d/generations`, { json: { generation: generation(8, 'queued', { selectedFeature: 'animation' }), quote: { credits: 34, lines: [] }, charged: true } }],
  ])
}

const biped = { rig: { type: 'biped', blocked: null } }

describe('zetta refine animate', () => {
  it('quotes one charge per animation and sends the website’s body', async () => {
    const { fetch, calls } = api(biped)
    const run = await zetta(['refine', 'animate', '7', '--animation', 'walk,run', '--in-place', '--file-format', 'fbx', '--dry-run'], { fetch, env })
    expect(run.code).toBe(0)
    expect(run.json()).toMatchObject({
      dryRun: true,
      credits: 34,
      request: { spec: { postProcess: ['animation_retarget'] }, sourcePostId: 7, animations: ['walk', 'run'], animateInPlace: true, animationOutFormat: 'fbx' },
    })
    // The quote holds the code once (the server refuses a repeated one); the CLI multiplies it.
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toEqual({ postProcess: ['animation_retarget'] })
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))).toBe(false)
  })

  it('takes --animation repeated, and starts the job with --yes', async () => {
    const { fetch, calls } = api(biped)
    const run = await zetta(['refine', 'animate', '7', '--animation', 'idle', '--animation', 'jump', '--yes', '--no-wait'], { fetch, env })
    expect(run.code).toBe(0)
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))!
    expect(create.body).toMatchObject({ sourcePostId: 7, animations: ['idle', 'jump'], origin: 'cli' })
    expect(create.body).not.toHaveProperty('animationOutFormat')
  })

  it('asks for a fresh Auto Rig when the model has none, or an outdated one (exit 7)', async () => {
    for (const source of [{ rig: null }, { rig: { type: 'biped', blocked: 'rig_outdated' } }]) {
      const { fetch, calls } = api(source)
      const run = await zetta(['refine', 'animate', '7', '--animation', 'walk', '--dry-run'], { fetch, env })
      expect(run.code).toBe(7)
      expect(run.errorJson().error.code).toBe('RIG_REQUIRED')
      expect(calls.some((c) => c.url.endsWith('/3d/quote'))).toBe(false)
    }
  })

  it('refuses a clip the body cannot play (exit 2)', async () => {
    const { fetch } = api({ rig: { type: 'quadruped', blocked: null } })
    const run = await zetta(['refine', 'animate', '7', '--animation', 'run', '--dry-run'], { fetch, env })
    expect(run.code).toBe(2)
    expect(run.errorJson().error.code).toBe('ANIMATION_DOES_NOT_FIT')
    const avian = await zetta(['refine', 'animate', '7', '--animation', 'walk', '--dry-run'], { fetch: api({ rig: { type: 'avian', blocked: 'no_animations' } }).fetch, env })
    expect(avian.code).toBe(2)
  })

  it('refuses a dressed character, and one with other models added, before any quote (exit 2)', async () => {
    const dressed = api({ ...biped, selectedFeature: 'outfit' })
    const run = await zetta(['refine', 'animate', '7', '--animation', 'walk', '--dry-run'], { fetch: dressed.fetch, env })
    expect(run.code).toBe(2)
    expect(run.errorJson().error).toMatchObject({ code: 'DRESSED_MODEL', message: expect.stringContaining('without its clothes') })
    const armed = api({ selectedFeature: 'upload', rig: { type: 'biped', blocked: 'added_parts' } })
    const other = await zetta(['refine', 'animate', '7', '--animation', 'walk', '--dry-run'], { fetch: armed.fetch, env })
    expect(other.code).toBe(2)
    expect(other.errorJson().error).toMatchObject({ code: 'ADDED_PARTS', message: expect.stringContaining('on the website') })
    for (const calls of [dressed.calls, armed.calls]) expect(calls.some((c) => c.url.endsWith('/3d/quote'))).toBe(false)
    const shown = await zetta(['asset', 'get', '7', '--output', 'text'], { fetch: api({ rig: { type: 'biped', blocked: 'added_parts' } }).fetch, env })
    expect(shown.stdout).toContain('rig:      biped · other models were added to it: animate it on the website')
  })

  it('leaves the check to the server when it does not say what the rig is', async () => {
    const { fetch } = api({})
    const run = await zetta(['refine', 'animate', '7', '--animation', 'march', '--dry-run'], { fetch, env })
    expect(run.code).toBe(0)
  })

  it('needs one to five known animations (exit 2)', async () => {
    const { fetch } = api(biped)
    expect((await zetta(['refine', 'animate', '7', '--dry-run'], { fetch, env })).code).toBe(2)
    expect((await zetta(['refine', 'animate', '7', '--animation', 'moonwalk', '--dry-run'], { fetch, env })).code).toBe(2)
    expect((await zetta(['refine', 'animate', '7', '--animation', 'idle,walk,run,jump,climb,dive', '--dry-run'], { fetch, env })).code).toBe(2)
  })

  it('shows on `asset get` what the rig can be animated with', async () => {
    const { fetch } = api(biped)
    const run = await zetta(['asset', 'get', '7', '--output', 'text'], { fetch, env })
    expect(run.stdout).toContain('rig:      biped · animate with: idle, walk, run')
    const json = await zetta(['asset', 'get', '7'], { fetch, env })
    expect(json.json().rig).toMatchObject({ type: 'biped', blocked: null })
  })
})

describe('timesQuote', () => {
  it('multiplies the credits and repeats the lines', () => {
    const quote = { credits: 17, lines: [{ code: 'animation_retarget', label: '3D Animation', credits: 17 }] }
    expect(timesQuote(quote, 3)).toEqual({ credits: 51, lines: [quote.lines[0], quote.lines[0], quote.lines[0]] })
    expect(timesQuote(quote, undefined)).toBe(quote)
    expect(timesQuote(quote, 1)).toBe(quote)
  })
})
