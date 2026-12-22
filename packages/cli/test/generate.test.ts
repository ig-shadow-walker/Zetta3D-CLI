import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fakeFetch } from './fake-fetch'
import { generation, tokenFor, zetta } from './harness'

const API = 'https://api.zetta3d.ai/api'

function pngFile(dir: string, name = 'chair.png', size = 512): string {
  const bytes = new Uint8Array(64)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  new DataView(bytes.buffer).setUint32(16, size)
  new DataView(bytes.buffer).setUint32(20, size)
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return path
}

const entitlements = {
  plan: 'creator',
  entitlements: { maxMultiViewImages: 4, allowsLowPoly: true, allowsQuadMesh: true, allowsCustomFaceCount: true, maxFaceCount: 2_000_000, allowsZettaN25: true, allowsZettaNp1: true, allowsPostProcess: true, allowsPrivateGenerations: true, allowsSplat: true, maxConcurrentJobs: 3 },
}
/** A free account's 3D entitlements: nothing but N2, whose controls are open on every plan. */
const FREE_3D = { maxMultiViewImages: 0, allowsLowPoly: false, allowsQuadMesh: false, allowsCustomFaceCount: false, maxFaceCount: 500_000, allowsZettaN25: false, allowsZettaNp1: false, allowsPostProcess: false, allowsPrivateGenerations: false, allowsSplat: false, maxConcurrentJobs: 1 }

function routes(extra: Array<[string | RegExp, unknown]> = []) {
  return fakeFetch([
    [`GET ${API}/3d/entitlements`, { json: entitlements }],
    [`POST ${API}/3d/quote`, { json: { credits: 50, lines: [{ code: 'textured', label: 'Textured model', credits: 50 }] } }],
    [/^POST https:\/\/api\.zetta3d\.ai\/api\/3d\/uploads$/, { json: { uploadUrl: `${API}/3d/uploads/relay?ticket=t1`, method: 'PUT', headers: { 'Content-Type': 'image/png' }, key: 'inputImg/1/a.png', fileUrl: 'https://files.example/a.png' } }],
    [`PUT ${API}/3d/uploads/relay`, { json: { key: 'inputImg/1/a.png', bytes: 64 } }],
    [`POST ${API}/3d/generations`, { json: { generation: generation(42, 'queued'), quote: { credits: 50, lines: [] }, charged: true } }],
    ...(extra as Array<[string | RegExp, never]>),
  ])
}

describe('zetta generate', () => {
  it('prices with --dry-run without uploading or spending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '--image', pngFile(dir), '--engine', 'n2.5', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(run.json()).toMatchObject({ dryRun: true, credits: 50 })
    expect(calls.some((c) => c.url.includes('/3d/uploads'))).toBe(false)
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))).toBe(false)
  })

  it('refuses to spend without a terminal unless confirmed (exit 5)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '--image', pngFile(dir)], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(5)
    expect(run.errorJson().error).toMatchObject({ code: 'SPEND_NOT_CONFIRMED', details: { credits: 50 } })
    expect(calls.some((c) => c.url.includes('/3d/uploads'))).toBe(false)
  })

  it('refuses when the price is over --max-credits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch } = routes()
    const run = await zetta(['generate', '--image', pngFile(dir), '--max-credits', '10'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(5)
    expect(run.errorJson().error.code).toBe('SPEND_LIMIT')
  })

  it('uploads, submits with an idempotency key and returns the asset id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '--image', pngFile(dir), '--engine', 'n2.5', '--title', 'Chair', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(run.json()).toMatchObject({ id: 42, status: 'queued', credits: 50, charged: true, next: 'zetta asset wait 42' })
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))!
    expect(create.headers['idempotency-key']).toBeTruthy()
    expect(create.body).toMatchObject({ imageUrl: 'https://files.example/a.png', model: 'n25', title: 'Chair', origin: 'cli' })
  })

  it('rejects impossible combinations before anything is sent (exit 2)', async () => {
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '-p', 'a chair', '--engine', 'np1', '--parts', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(2)
    expect(run.errorJson().error.code).toBe('BUILD_PROBLEMS')
    expect(calls.some((c) => c.url.endsWith('/3d/generations'))).toBe(false)
    expect(calls.some((c) => c.url.includes('/2d/'))).toBe(false)
  })

  it('uses Zetta N3 when no engine is named, sending the prompt straight to it', async () => {
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '-p', 'a brass lantern', '--negative-prompt', 'text, logos', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(calls.some((c) => c.url.includes('/2d/') || c.url.includes('/3d/uploads'))).toBe(false)
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toEqual({ generation: { base: 'textured', modifiers: ['pbr'] }, model: 'n3' })
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))!
    expect(create.body).toEqual({
      spec: { generation: { base: 'textured', modifiers: ['pbr'] } },
      prompt: 'a brass lantern',
      negativePrompt: 'text, logos',
      faceCount: 1_000_000,
      textureAlignment: 'geometry',
      model: 'n3',
      origin: 'cli',
    })
  })

  it('takes n3 by name, with --upscale, ultra detail and 8K textures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '-i', pngFile(dir), '--engine', 'n3', '--upscale', '--quality', 'ultra', '--texture-quality', '8k', '--fast-texture', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toEqual({
      generation: { base: 'textured', modifiers: ['pbr', 'detailed_geometry', 'extreme_texture'] },
      model: 'n3',
    })
    expect(run.json().request).toMatchObject({ upscale: true, faceCount: 2_000_000, model: 'n3' })
    expect(run.json().request).not.toHaveProperty('textureFast')
  })

  it('refuses low-poly, quads and N3-only options where they do not apply (exit 2), before anything is sent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const cases: Array<[string[], string]> = [
      [['-i', pngFile(dir), '--quality', 'lowpoly'], 'LOWPOLY_NOT_SUPPORTED'],
      [['-i', pngFile(dir), '--quads'], 'QUADS_NOT_SUPPORTED'],
      [['-i', pngFile(dir), '--negative-prompt', 'legs'], 'NEGATIVE_PROMPT_NEEDS_PROMPT'],
      [['-p', 'a chair', '--upscale'], 'UPSCALE_NEEDS_PICTURE'],
      [['-p', 'a chair', '--engine', 'n2.5', '--negative-prompt', 'legs'], 'NEGATIVE_PROMPT_NOT_SUPPORTED'],
      [['-i', pngFile(dir), '--engine', 'np1', '--upscale'], 'UPSCALE_NOT_SUPPORTED'],
    ]
    for (const [args, code] of cases) {
      const { fetch, calls } = routes()
      const run = await zetta(['generate', ...args, '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
      expect(run.code).toBe(2)
      expect(run.errorJson().error.details.problems.map((p: { code: string }) => p.code)).toEqual([code])
      expect(calls.some((c) => c.url.endsWith('/3d/generations') || c.url.includes('/3d/uploads') || c.url.includes('/2d/'))).toBe(false)
    }
    const { fetch } = routes()
    const lowpoly = await zetta(['generate', '-i', pngFile(dir), '--quality', 'lowpoly', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(lowpoly.errorJson().error.message).toMatch(/Zetta N3 does not build low-poly meshes\. Use the Smart engines Zetta Np1 or Np1\.5/)
  })

  it('refuses a negative prompt over 255 characters (exit 2)', async () => {
    const { fetch } = routes()
    const run = await zetta(['generate', '-p', 'a chair', '--negative-prompt', 'x'.repeat(256), '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(2)
  })

  it('makes text to 3D as the Studio does on N2.5: a picture first, then the model from it', async () => {
    const { fetch, calls } = routes([
      [`POST ${API}/2d/generate`, { json: { postId: 3, images: [{ base64: 'iVBORw0KGgo=', contentType: 'image/png', bytes: 8 }], text: null, model: 'image' } }],
    ])
    const run = await zetta(['generate', '-p', 'a brass lantern', '--engine', 'n2.5', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    const picture = calls.find((c) => c.url.endsWith('/2d/generate'))!
    expect(picture.body).toEqual({ prompt: 'a brass lantern', for3D: true })
    const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/3d/generations'))!
    expect(create.body).toMatchObject({
      prompt: 'a brass lantern',
      imageUrl: 'https://files.example/a.png',
      imageFromPrompt: true,
      model: 'n25',
      faceCount: 1_000_000,
      textureAlignment: 'geometry',
      spec: { generation: { base: 'textured', modifiers: ['pbr'] } },
    })
  })

  it('prices a dry run without making the picture', async () => {
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '-p', 'a brass lantern', '--engine', 'n2.5', '--quality', 'lowpoly', '--quads', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(calls.some((c) => c.url.includes('/2d/'))).toBe(false)
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toMatchObject({ generation: { base: 'lowpoly' }, model: 'n25' })
    expect(run.json().request).toMatchObject({ faceCount: 10_000, polygonType: 'quadrilateral', imageFromPrompt: true })
  })

  it('takes the Smart engines, extreme textures and the older 8k spelling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    for (const tier of ['extreme', '8k']) {
      const { fetch, calls } = routes()
      const run = await zetta(['generate', '-i', pngFile(dir), '--engine', 'np1.5', '--faces', '8000', '--texture-quality', tier, '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
      expect(run.code).toBe(0)
      expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toEqual({
        generation: { base: 'textured', modifiers: ['pbr', 'extreme_texture', 'custom_face_count'] },
        model: 'np15',
      })
    }
  })

  it('never makes an 8K texture on quads (exit 2), as the server refuses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '-i', pngFile(dir), '--engine', 'np1.5', '--quads', '--texture-quality', 'extreme', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(2)
    expect(run.errorJson().error.details.problems.map((p: { code: string }) => p.code)).toEqual(['QUAD_NO_8K'])
    expect(calls.some((c) => c.url.endsWith('/3d/generations'))).toBe(false)
    const hd = await zetta(['generate', '-i', pngFile(dir), '--engine', 'np1.5', '--quads', '--texture-quality', 'detailed', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(hd.code).toBe(0)
  })

  it('refuses quads on Np1 and extreme textures on N2.5 (exit 2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch } = routes()
    const quads = await zetta(['generate', '-i', pngFile(dir), '--engine', 'np1', '--quads', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(quads.code).toBe(2)
    expect(quads.errorJson().error.details.problems[0].code).toBe('QUADS_NOT_SUPPORTED')
    const extreme = await zetta(['generate', '-i', pngFile(dir), '--engine', 'n2.5', '--texture-quality', 'extreme', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(extreme.code).toBe(2)
    expect(extreme.errorJson().error.details.problems[0].code).toBe('TEXTURE_QUALITY_NOT_SUPPORTED')
  })

  it('no longer offers Zetta N1, and says so when a saved default still names it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const flag = await zetta(['generate', '-i', pngFile(dir), '--engine', 'n1', '--dry-run'], { env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(flag.code).toBe(2)
    const configDir = mkdtempSync(join(tmpdir(), 'zg-cfg-'))
    expect((await zetta(['config', 'set', 'defaults.engine', 'n1'], { configDir })).code).toBe(0)
    const saved = await zetta(['generate', '-i', pngFile(dir), '--dry-run'], { configDir, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(saved.code).toBe(2)
    expect(saved.errorJson().error.message).toMatch(/Zetta N1 has been retired/)
  })

  it('still takes n2.5 and n25 by name, and a saved default of either', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    for (const engine of ['n2.5', 'n25']) {
      const { fetch, calls } = routes()
      const run = await zetta(['generate', '-i', pngFile(dir), '--engine', engine, '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
      expect(run.code).toBe(0)
      expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toMatchObject({ model: 'n25' })
    }
    const configDir = mkdtempSync(join(tmpdir(), 'zg-cfg-'))
    expect((await zetta(['config', 'set', 'defaults.engine', 'n2.5'], { configDir })).code).toBe(0)
    const { fetch, calls } = routes()
    const saved = await zetta(['generate', '-i', pngFile(dir), '--dry-run'], { configDir, fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(saved.code).toBe(0)
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toMatchObject({ model: 'n25' })
  })

  it('takes Zetta N2 by flag or saved default, on a paid plan too', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const flag = await zetta(['generate', '-i', pngFile(dir), '--engine', 'n2', '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(flag.code).toBe(0)
    expect(flag.json().request).toMatchObject({ model: 'n2' })
    const configDir = mkdtempSync(join(tmpdir(), 'zg-cfg-'))
    expect((await zetta(['config', 'set', 'defaults.engine', 'n2'], { configDir })).code).toBe(0)
    const saved = await zetta(['generate', '-i', pngFile(dir), '--dry-run'], { fetch, configDir, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(saved.code).toBe(0)
    expect(saved.json().request).toMatchObject({ model: 'n2' })
    expect(calls.filter((c) => c.url.endsWith('/3d/quote'))).toHaveLength(2)
  })

  it('takes the four sides as views, front required', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = routes()
    const run = await zetta(['generate', '--view', `front=${pngFile(dir, 'f.png')}`, '--view', `back=${pngFile(dir, 'b.png')}`, '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(calls.find((c) => c.url.endsWith('/3d/quote'))!.body).toMatchObject({ generation: { modifiers: ['multi_view', 'pbr'] } })
    const top = await zetta(['generate', '--view', `top=${pngFile(dir, 't.png')}`, '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(top.code).toBe(2)
    const noFront = await zetta(['generate', '--view', `left=${pngFile(dir, 'l.png')}`, '--view', `back=${pngFile(dir, 'b.png')}`, '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(noFront.code).toBe(2)
    expect(noFront.errorJson().error.details.problems[0].code).toBe('FRONT_VIEW_REQUIRED')
  })

  it('waits and downloads with --out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch } = routes([
      [`GET ${API}/3d/generations/42/download`, { json: { key: 'gen3d/1/42/model.glb', url: 'https://files.example/model.glb', expiresInSeconds: 900 } }],
      [`GET ${API}/3d/generations/42`, { json: { generation: generation(42, 'success'), queuePosition: null } }],
      ['GET https://files.example/model.glb', { text: 'glTF' }],
    ])
    const run = await zetta(['generate', '--image', pngFile(dir), '--yes', '--out', join(dir, 'out')], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    const result = run.json()
    expect(result.status).toBe('success')
    expect(result.files[0].path).toContain('42-model.glb')
    expect(existsSync(result.files[0].path)).toBe(true)
    expect(readFileSync(result.files[0].path, 'utf8')).toBe('glTF')
  })

  it('runs a free account on Zetta N2 when no engine is named, from the prompt alone', async () => {
    const free = { plan: 'free', entitlements: { ...FREE_3D } }
    const { fetch, calls } = fakeFetch([
      [`GET ${API}/3d/entitlements`, { json: free }],
      [`POST ${API}/3d/quote`, { json: { credits: 47, lines: [{ code: 'textured', label: 'Textured model', credits: 47 }] } }],
      [`POST ${API}/3d/generations`, { json: { generation: generation(43, 'queued'), quote: { credits: 47, lines: [] }, charged: true } }],
    ])
    const run = await zetta(['generate', '-p', 'a chair', '--quality', 'ultra', '--faces', '1500000', '--yes', '--no-wait'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    const sent = calls.find((c) => c.url.endsWith('/3d/generations'))!.body as Record<string, unknown>
    expect(sent).toMatchObject({ model: 'n2', prompt: 'a chair', faceCount: 1_500_000, origin: 'cli' })
    // No picture is drawn first, and no tuning option is sent.
    expect(calls.some((c) => c.url.includes('/2d/'))).toBe(false)
    expect(sent).not.toHaveProperty('textureAlignment')
  })

  it('tells a free account that other engines need a plan, and to use n2 (PLAN_REQUIRED, exit 4)', async () => {
    const { fetch, calls } = fakeFetch([[`GET ${API}/3d/entitlements`, { json: { plan: 'free', entitlements: { ...FREE_3D } } }]])
    const run = await zetta(['generate', '-p', 'a chair', '--engine', 'n3', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(4)
    expect(run.errorJson().error.code).toBe('PLAN_REQUIRED')
    expect(run.errorJson().error.message).toBe(
      'Zetta N3 needs a paid plan. Free accounts generate with Zetta N2 (engine n2) from their free credits; choose a plan for every engine.',
    )
    expect(calls.some((c) => c.url.includes('/2d/') || c.url.endsWith('/3d/quote'))).toBe(false)
  })

  it('refuses the tuning options on Zetta N2 before anything is charged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch, calls } = fakeFetch([[`GET ${API}/3d/entitlements`, { json: { plan: 'free', entitlements: { ...FREE_3D } } }]])
    const run = await zetta(['generate', '-i', pngFile(dir), '--delight', '--seed', '3', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(2)
    expect(run.errorJson().error.details.problems[0].code).toBe('TUNING_NOT_SUPPORTED')
    expect(calls.some((c) => c.url.endsWith('/3d/quote'))).toBe(false)
  })

  it('runs a paid plan on Zetta N3 when no engine is named', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zg-'))
    const { fetch } = routes()
    const run = await zetta(['generate', '-i', pngFile(dir), '--dry-run'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(run.json().request).toMatchObject({ model: 'n3' })
  })

  it('checks the plan before spending', async () => {
    const { fetch } = fakeFetch([
      [`GET ${API}/3d/entitlements`, { json: { plan: 'free', entitlements: { ...entitlements.entitlements, allowsZettaN25: false } } }],
    ])
    const run = await zetta(['generate', '-p', 'a chair', '--engine', 'n2.5', '--yes'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(4)
    expect(run.errorJson().error.code).toBe('PLAN_CAPABILITY_REQUIRED')
  })
})

describe('zetta catalog', () => {
  it('lists Zetta N3 first, as the default and recommended engine, with its limits', async () => {
    const run = await zetta(['catalog', 'engines', '--json'])
    expect(run.code).toBe(0)
    const engines = run.json().generate as Array<Record<string, unknown>>
    expect(engines.map((e) => e.flag)).toEqual(['n3', 'n2.5', 'n2', 'np1', 'np1.5'])
    expect(engines.find((e) => e.id === 'n2')).toMatchObject({ label: 'Zetta N2', paidOnly: false, freeDefault: true, default: false, qualities: ['high', 'ultra'] })
    expect(engines[0]).toMatchObject({
      id: 'n3',
      label: 'Zetta N3',
      description: 'Our newest engine: sharper detail, 8K textures.',
      tab: 'Generate 3D',
      default: true,
      recommended: true,
      paidOnly: true,
      qualities: ['high', 'ultra'],
      polygonTypes: ['triangle'],
      textureQualities: ['standard', 'detailed', 'extreme'],
      parts: true,
    })
    expect(engines[0]!.faceCounts).toEqual([
      { quality: 'high', polygonType: 'triangle', min: 20_000, max: 2_000_000, default: 1_000_000 },
      { quality: 'ultra', polygonType: 'triangle', min: 20_000, max: 5_000_000, default: 2_000_000 },
    ])
    expect(engines.slice(1).every((e) => e.default === false)).toBe(true)
    const text = await zetta(['catalog', 'engines', '--output', 'text'])
    expect(text.stdout).toMatch(/n3 \(default\)/)
    expect(text.stdout).toMatch(/n2 \(free accounts' default\)/)
  })

  it('shows N3 on the plan, from the same flag as N2.5', async () => {
    const { fetch } = fakeFetch([
      [`GET ${API}/3d/entitlements`, { json: entitlements }],
      [`GET ${API}/2d/entitlements`, { json: { entitlements: { allowsImageEditing: true, allows4kImages: true, allowsProImageModel: true } } }],
    ])
    const run = await zetta(['catalog', 'entitlements'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(run.json().threeD.engines).toEqual({ n3: true, n25: true, n2: true, np1: true, np15: true })
    expect(run.json().images).toMatchObject({ freeImagesLeft: null, freeImageLimit: null })
  })

  it('shows a free account what it may do: N2 and its free pictures left', async () => {
    const { fetch } = fakeFetch([
      [`GET ${API}/3d/entitlements`, { json: { plan: 'free', entitlements: FREE_3D } }],
      [
        `GET ${API}/2d/entitlements`,
        { json: { plan: 'free', entitlements: { allowsImageEditing: true, allows4kImages: false, allowsProImageModel: false, maxImageResolution: '1K', freeImageLimit: 10, freeImagesLeft: 7 } } },
      ],
    ])
    const run = await zetta(['catalog', 'entitlements'], { fetch, env: { ZETTA_TEST_SIGN_IN: tokenFor() } })
    expect(run.code).toBe(0)
    expect(run.json().threeD).toMatchObject({ generate: true, paidPlan: false, engines: { n3: false, n25: false, n2: true, np1: false, np15: false }, finishingTools: false })
    expect(run.json().images).toEqual({ editing: true, fourK: false, proEngine: false, maxResolution: '1K', freeImageLimit: 10, freeImagesLeft: 7 })
  })
})
