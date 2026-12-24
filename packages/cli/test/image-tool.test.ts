import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodePng } from '@zetta3d/sdk'
import { describe, expect, it } from 'vitest'
import { fakeFetch } from './fake-fetch'
import { tokenFor, zetta } from './harness'

const API = 'https://api.zetta3d.ai/api'
const env = { ZETTA_TEST_SIGN_IN: tokenFor() }
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII='
const paid = [`GET ${API}/2d/entitlements`, { json: { plan: 'creator', entitlements: { allowsImageEditing: true, allows4kImages: true, allowsProImageModel: true, maxImageResolution: null, freeImageLimit: null, freeImagesLeft: null } } }] as [string, { json: unknown }]
const free = (left: number) => [`GET ${API}/2d/entitlements`, { json: { plan: 'free', entitlements: { allowsImageEditing: true, allows4kImages: false, allowsProImageModel: false, maxImageResolution: '1K', freeImageLimit: 10, freeImagesLeft: left } } }] as [string, { json: unknown }]
const answer = (over: Record<string, unknown> = {}) => ({
  json: { postId: 900, images: [{ base64: PNG, contentType: 'image/png', bytes: 70 }], text: null, model: 'flash', tool: 'cutout', prompt: 'Cut out', aspectRatio: '1:1', resolution: '1K', layers: null, pictures: 1, ...over },
})
const toolCall = (calls: Array<{ url: string; body: unknown }>) => calls.find((c) => c.url.endsWith('/2d/tools'))

describe('zetta image tool (2026-12-09)', () => {
  it('cuts out a library picture and saves the result', async () => {
    const { fetch, calls } = fakeFetch([paid, [`POST ${API}/2d/tools`, answer()]])
    const dir = mkdtempSync(join(tmpdir(), 'ztool-'))
    const run = await zetta(['image', 'tool', 'cutout', 'image:812', '--target', ' the red car ', '--out', dir, '--json'], { fetch, env })
    expect(run.code).toBe(0)
    expect(toolCall(calls)!.body).toEqual({ tool: 'cutout', sourcePostId: 812, target: 'the red car' })
    const out = JSON.parse(run.stdout) as { imageId: number; files: Array<{ path: string }>; pictures: number; tool: string }
    expect(out).toMatchObject({ imageId: 900, pictures: 1, tool: 'cutout' })
    expect(out.files[0]!.path).toContain('cutout-900')
  })

  it('sends a local file inline, one layer of a split by image:<id>/<n>, and every field a tool takes', async () => {
    const { fetch, calls } = fakeFetch([paid, [`POST ${API}/2d/tools`, answer({ tool: 'effect' })]])
    const dir = mkdtempSync(join(tmpdir(), 'ztool-'))
    const logo = join(dir, 'logo.png')
    const bytes = await encodePng({ width: 200, height: 200, data: new Uint8Array(200 * 200 * 4).fill(128) })
    writeFileSync(logo, bytes)
    const run = await zetta(['image', 'tool', 'effect', 'image:812/2', '--instruction', 'print it on the mug', '--graphic', logo, '--no-download'], { fetch, env })
    expect(run.stderr).toBe('')
    expect(toolCall(calls)!.body).toEqual({ tool: 'effect', sourcePostId: 812, sourceIndex: 2, graphic: { data: Buffer.from(bytes).toString('base64'), contentType: 'image/png' }, instruction: 'print it on the mug' })
  })

  it('names the layers it made, and how many pictures they counted as', async () => {
    const { fetch, calls } = fakeFetch([paid, [`POST ${API}/2d/tools`, answer({ tool: 'layers', layers: ['Background', 'Cat', 'Lamp'], pictures: 3, images: [1, 2, 3].map(() => ({ base64: PNG, contentType: 'image/png', bytes: 70 })) })]])
    const dir = mkdtempSync(join(tmpdir(), 'ztool-'))
    const run = await zetta(['image', 'tool', 'layers', 'image:812', '--names', 'cat', '--names', 'lamp', '--out', dir, '--output', 'text'], { fetch, env })
    expect(run.code).toBe(0)
    expect(toolCall(calls)!.body).toEqual({ tool: 'layers', sourcePostId: 812, names: ['cat', 'lamp'] })
    expect(run.stdout).toContain('layers: Background, Cat, Lamp')
    expect(run.stdout).toContain('counted as 3 pictures')
  })

  it('saves a vector picture as its preview and an .svg file', async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Hi</text></svg>'
    const images = [{ base64: PNG, contentType: 'image/png', bytes: 70 }, { base64: Buffer.from(svg).toString('base64'), contentType: 'image/svg+xml', bytes: svg.length }]
    const { fetch } = fakeFetch([paid, [`POST ${API}/2d/tools`, answer({ tool: 'vector', images, pictures: 5 })]])
    const dir = mkdtempSync(join(tmpdir(), 'ztool-'))
    const run = await zetta(['image', 'tool', 'vector', '--description', 'a badge', '--out', dir], { fetch, env })
    expect(run.code).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(['vector-900-1.png', 'vector-900-2.svg'])
    expect(readFileSync(join(dir, 'vector-900-2.svg'), 'utf8')).toBe(svg)
  })

  it('makes a sticker from words alone, and refuses a picture-less tool before sending', async () => {
    const { fetch, calls } = fakeFetch([paid, [`POST ${API}/2d/tools`, answer({ tool: 'sticker' })]])
    const ok = await zetta(['image', 'tool', 'sticker', '--description', 'a fox', '--no-download'], { fetch, env })
    expect(ok.code).toBe(0)
    expect(toolCall(calls)!.body).toEqual({ tool: 'sticker', description: 'a fox' })
    const missing = await zetta(['image', 'tool', 'upscale', '--size', '4K'], { fetch, env })
    expect(missing.code).toBe(2)
    expect(calls.filter((c) => c.url.endsWith('/2d/tools'))).toHaveLength(1)
  })

  it('on a free account, refuses a job its free pictures cannot cover, and sends 1K', async () => {
    const { fetch, calls } = fakeFetch([free(3), [`POST ${API}/2d/tools`, answer({ tool: 'reframe' })]])
    const vector = await zetta(['image', 'tool', 'vector', 'image:812'], { fetch, env })
    expect(vector.code).toBe(4)
    expect(vector.stderr + vector.stdout).toContain('needs 5 of your free pictures')
    const reframe = await zetta(['image', 'tool', 'reframe', 'image:812', '--aspect-ratio', '16:9', '--no-download'], { fetch, env })
    expect(reframe.code).toBe(0)
    expect(toolCall(calls)!.body).toEqual({ tool: 'reframe', sourcePostId: 812, aspectRatio: '16:9', resolution: '1K' })
  })
})
