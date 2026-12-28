import {
  ANIMATION_IDS,
  ANIMATIONS_FOR,
  buildRefineRequest,
  checkEntitlements,
  CONVERT_FORMATS,
  CONVERT_ORIENTATIONS,
  CONVERT_TEXTURE_FORMATS,
  FBX_PRESETS,
  fileFormat,
  MAX_ANIMATIONS_PER_RUN,
  fromBase64,
  REFINE_TOOLS,
  RIG_OUT_FORMATS,
  RIG_SPECS,
  RIG_TYPES,
  SEGMENT_GRANULARITIES,
  TEXTURE_VIEW_SLOTS,
  textureReferenceEditRequest,
  toBase64,
  UV_ORIENTATIONS,
  ZettaError,
  type Generation,
  type MeshFormat,
  type RigType,
  type RefineInput,
  type RefineToolId,
  type TextureViewSlot,
  type ZettaClient,
} from '@zetta3d/sdk'
import { z } from 'zod'
import type { Context } from '../core/context'
import { defineCommand, spendShape, waitShape } from '../core/define'
import { usageError } from '../core/errors'
import { renderJob, runPaidJob, type WaitFlags } from '../core/jobs'
import type { SpendFlags } from '../core/spend'
import { inlinePicture, isUrl, resolvePicture, uploadLocal } from '../core/local-files'
import { failOnProblems, planLimits } from './generate'

const common = {
  source: z.string().describe('The model: an asset id, a local .glb file, or a URL to a .glb/.obj/.fbx.'),
  title: z.string().max(200).optional().describe('Title of the new asset.'),
  tag: z.array(z.string()).optional().describe('Tags for the new asset.'),
  visibility: z.enum(['public', 'private']).optional().describe('Share publicly, or keep private.'),
  format: z.array(z.string()).optional().describe('When downloading: only these formats.'),
  ...spendShape,
  ...waitShape,
}

type CommonInput = SpendFlags & WaitFlags & { source: string; title?: string; tag?: string[]; visibility?: 'public' | 'private'; idempotencyKey?: string; format?: string[] }

interface ResolvedSource {
  fields: { sourcePostId?: number; sourceFileUrl?: string; sourceFormat?: MeshFormat[]; sourceQuads?: boolean }
  /** The library asset, when the source is one. */
  generation?: Generation
  /** Uploads a local file only once the spend is approved. */
  finish: () => Promise<{ sourcePostId?: number; sourceFileUrl?: string }>
}

const FORMAT_OF: Record<string, MeshFormat> = { glb: 'GLB', fbx: 'FBX', obj: 'OBJ', zip: 'OBJ' }

async function resolveSource(ctx: Context, client: ZettaClient, source: string): Promise<ResolvedSource> {
  if (/^\d+$/.test(source)) {
    const id = Number(source)
    const { generation } = await client.generations.get(id)
    if (generation.status !== 'success') {
      throw new ZettaError({ code: 'GEN3D_NOT_READY', message: `#${id} is ${generation.status}; it must finish first.`, details: { id }, status: 409 })
    }
    const formats = [...new Set((generation.result?.files ?? []).map((f) => FORMAT_OF[fileFormat(f)]).filter((f): f is MeshFormat => Boolean(f)))]
    const quads = generation.polygonType === 'quadrilateral'
    return {
      fields: { sourcePostId: id, ...(formats.length ? { sourceFormat: formats } : {}), ...(quads ? { sourceQuads: true } : {}) },
      generation,
      finish: async () => ({ sourcePostId: id }),
    }
  }
  if (isUrl(source)) return { fields: { sourceFileUrl: source }, finish: async () => ({ sourceFileUrl: source }) }
  if (!/\.glb$/i.test(source)) throw usageError('Local models must be .glb files. For OBJ or FBX, pass a URL, or import a GLB with `zetta asset import`.')
  const placeholder = `https://placeholder.invalid/${encodeURIComponent(source.split(/[/\\]/).pop() ?? 'model.glb')}`
  return {
    fields: { sourceFileUrl: placeholder, sourceFormat: ['GLB'] },
    finish: async () => ({ sourceFileUrl: (await uploadLocal(ctx, client, source, 'model')).fileUrl }),
  }
}

/**
 * What the website's 3D Studio does on the visitor's own computer, free on every plan. There is no job
 * for it here, so an account whose plan stops these two tools is told where the free ones are.
 */
const FREE_IN_BROWSER: Partial<Record<RefineToolId, { engine: string; path: string }>> = {
  retopo: { engine: 'Zetta R1 Flash', path: '/3d-studio?tool=retopologize' },
  uv: { engine: 'Smart UV Flash', path: '/3d-studio?tool=smart-uv' },
}

/** Shared path of every finishing tool: resolve → validate → plan check → quote → spend → submit. */
async function runRefine(
  ctx: Context,
  tool: RefineToolId,
  input: CommonInput,
  options: Record<string, unknown>,
  extra: { prepareOptions?: () => Promise<Record<string, unknown>>; checkSource?: (source: ResolvedSource) => void } = {},
) {
  const client = await ctx.client()
  const source = await resolveSource(ctx, client, input.source)
  extra.checkSource?.(source)
  const metadata = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.tag?.length ? { tags: input.tag } : {}),
    ...(input.visibility ? { availability: input.visibility } : {}),
  }
  const draft = buildRefineRequest(tool, { ...source.fields, ...metadata, ...options } as RefineInput)
  if (!draft.ok) failOnProblems(draft.problems)
  const limits = await planLimits(client)
  if (limits) {
    const problems = checkEntitlements(draft.request, limits)
    if (problems.length) {
      const free = FREE_IN_BROWSER[tool]
      const hint = free && `${REFINE_TOOLS[tool].label} is free on every plan with ${free.engine}, which runs in the browser: ${ctx.profile.siteUrl}${free.path}. To run it from here, see \`zetta billing plans\`, or redeem a trial code with \`zetta account redeem <code>\`.`
      failOnProblems(problems, 'Your plan does not allow this', hint)
    }
  }
  for (const warning of draft.warnings) ctx.out.warn(warning)
  return runPaidJob(ctx, client, {
    what: REFINE_TOOLS[tool].label,
    request: draft.request as unknown as Record<string, unknown>,
    quote: draft.quote,
    ...(draft.quoteTimes ? { quoteTimes: draft.quoteTimes } : {}),
    flags: input,
    ...(input.format ? { formats: input.format } : {}),
    prepare: async () => {
      const finalSource = await source.finish()
      const finalOptions = extra.prepareOptions ? { ...options, ...(await extra.prepareOptions()) } : options
      const { sourceFormat, sourceQuads } = source.fields
      const final = buildRefineRequest(tool, { ...finalSource, ...(sourceFormat ? { sourceFormat } : {}), ...(sourceQuads ? { sourceQuads } : {}), ...metadata, ...finalOptions } as RefineInput)
      if (!final.ok) failOnProblems(final.problems)
      return final.request as unknown as Record<string, unknown>
    },
  })
}

const pick = <T extends Record<string, unknown>>(value: T) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined))

export const refineRetopo = defineCommand({
  path: ['refine', 'retopo'],
  summary: 'Rebuild a model’s topology to a clean, lower polygon count.',
  description: 'Runs on Zetta R1 to an exact --faces budget: 500–20,000 triangles, or 500–10,000 with --quads (default 8,000).',
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    faces: z.number().int().positive().optional().describe('Target faces: 500–20,000 triangles or 500–10,000 quads. Default 8,000.'),
    quads: z.boolean().optional().describe('Quad topology.'),
    bake: z.boolean().optional().describe('Carry the textures onto the new mesh (default on; --no-bake for bare geometry).'),
    unwrapUvs: z.boolean().optional().describe('Unwrap fresh UVs in the same job, at no extra cost (replaces the UV layout).'),
    part: z.array(z.string()).optional().describe('Only these named parts of a segmented model.'),
  }),
  negatable: ['bake'],
  examples: ['zetta refine retopo 1234 --faces 5000 --quads --yes --wait', 'zetta refine retopo ./scan.glb --faces 2000 --unwrap-uvs --dry-run'],
  async run(ctx, input) {
    return runRefine(ctx, 'retopo', input, pick({ faces: input.faces, polygonType: input.quads ? 'quad' : undefined, bake: input.bake, unwrapUvs: input.unwrapUvs, partNames: input.part }))
  },
  text: renderJob,
})

export const refineSegment = defineCommand({
  path: ['refine', 'segment'],
  summary: 'Split a model into separate parts.',
  description: '--smart uses the smarter segmentation (optionally guided by --prompt).',
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    smart: z.boolean().optional().describe('Smart segmentation (better parts, costs more).'),
    granularity: z.enum(SEGMENT_GRANULARITIES).optional().describe('How finely to split.'),
    splitByConnectivity: z.boolean().optional().describe('Split disconnected pieces apart (default on; --no-split-by-connectivity to turn off).'),
    prompt: z.string().max(500).optional().describe('With --smart: which parts you want, e.g. "seat, legs, backrest".'),
  }),
  negatable: ['splitByConnectivity'],
  async run(ctx, input) {
    return runRefine(ctx, 'segment', input, pick({ mode: input.smart ? 'smart' : 'ai', granularity: input.granularity, splitByConnectivity: input.splitByConnectivity, prompt: input.prompt }))
  },
  text: renderJob,
})

export const refineUv = defineCommand({
  path: ['refine', 'uv'],
  summary: 'Unwrap clean UVs (Smart UV). Max 80,000 triangles.',
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    bake: z.boolean().optional().describe('Re-bake the existing texture onto the new UVs (off by default: bare UVs).'),
    orientation: z.enum(UV_ORIENTATIONS).optional().describe('Which way the model faces in the export (default as-is).'),
    compress: z.boolean().optional().describe('Compress geometry.'),
  }),
  async run(ctx, input) {
    return runRefine(ctx, 'uv', input, pick({ bake: input.bake, exportOrientation: input.orientation, compressGeometry: input.compress }))
  },
  text: renderJob,
})

export const refineTexture = defineCommand({
  path: ['refine', 'texture'],
  summary: 'Repaint a model’s texture from a reference picture, several views, or a description.',
  description: [
    'Give --reference (a picture of the look you want), --prompt (a description), or both; or reference pictures of several sides with --view.',
    'A description is turned into a reference picture first (needs image editing on your plan).',
  ].join('\n'),
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    reference: z.string().optional().describe('Reference picture: a file, URL or image:<id>.'),
    view: z.array(z.string()).optional().describe('Reference views as side=picture instead of --reference: front (required), back, left, right.'),
    prompt: z.string().max(2000).optional().describe('Describe the look, e.g. "weathered bronze with green patina".'),
    tier: z.enum(['standard', 'hd', '8k']).optional().describe('Texture resolution: standard (2K), hd (4K) or 8k. Each has its own price. Never 8k on a quad mesh (hd is its ceiling).'),
    alignment: z.enum(['image', 'geometry']).optional().describe('Follow the picture (default) or the mesh.'),
    pbr: z.boolean().optional().describe('PBR materials (default on; free on a retexture).'),
    bake: z.boolean().optional().describe('Bake material effects into the base texture (default on).'),
    fast: z.boolean().optional().describe('Faster setting of the standard tier.'),
    delight: z.boolean().optional().describe('Remove lighting baked into the reference first (default on).'),
    removeBg: z.boolean().optional().describe('Remove the reference pictures’ backgrounds first.'),
    part: z.array(z.string()).optional().describe('Only these named parts.'),
    seed: z.number().int().optional().describe('Texture seed.'),
  }),
  negatable: ['pbr', 'bake', 'delight'],
  examples: [
    'zetta refine texture 1234 --reference oak.jpg --tier hd --yes',
    'zetta refine texture 1234 --prompt "brushed steel" --dry-run',
    'zetta refine texture 1234 --view front=f.png --view back=b.png --dry-run',
  ],
  async run(ctx, input) {
    const views = parseTextureViews(input.view)
    if (views && (input.reference || input.prompt)) throw usageError('Use --view, or --reference/--prompt, not both.')
    if (!views && !input.reference && !input.prompt) throw usageError('Give --reference <picture>, --prompt <description> or --view side=<picture>.')
    if (views) {
      const placeholders = Object.fromEntries(Object.keys(views).map((side) => [side, 'https://placeholder.invalid/view.png']))
      return runRefine(ctx, 'texture', input, pick({ ...textureSettings(input), views: placeholders }), {
        prepareOptions: async () => {
          const client = await ctx.client()
          const resolved: Partial<Record<TextureViewSlot, string>> = {}
          for (const [side, source] of Object.entries(views) as Array<[TextureViewSlot, string]>) {
            resolved[side] = (await resolvePicture(ctx, client, source, { removeBackground: Boolean(input.removeBg), label: `the ${side} view` })).url
          }
          return { views: resolved }
        },
      })
    }
    const options = pick({
      ...textureSettings(input),
      imageUrl: 'https://placeholder.invalid/reference.png',
    })
    return runRefine(ctx, 'texture', input, options, {
      prepareOptions: async () => {
        const client = await ctx.client()
        if (!input.prompt) return { imageUrl: (await resolvePicture(ctx, client, input.reference!, { removeBackground: Boolean(input.removeBg), label: 'the reference' })).url }
        ctx.out.progress({ stage: 'image', message: 'Making a reference picture from the description…' })
        const reference = input.reference ? await referenceSource(input.reference) : await thumbnailSource(client, input.source)
        const request = textureReferenceEditRequest(input.prompt, reference as never)
        const result = await client.images.edit(request.body as never, crypto.randomUUID())
        const image = result.images[0]
        if (!image) throw new ZettaError({ code: 'IMAGE_GEN_NO_IMAGE', message: 'No reference picture came back for the description.' })
        const uploaded = await client.uploads.upload(new Blob([fromBase64(image.base64) as BlobPart], { type: image.contentType }), { contentType: image.contentType })
        return { imageUrl: uploaded.fileUrl }
      },
    })
  },
  text: renderJob,
})

interface TextureFlags {
  tier?: string
  alignment?: 'image' | 'geometry'
  pbr?: boolean
  bake?: boolean
  fast?: boolean
  delight?: boolean
  part?: string[]
  seed?: number
}

function textureSettings(input: TextureFlags): Record<string, unknown> {
  return {
    tier: input.tier,
    textureAlignment: input.alignment === 'image' ? 'original_image' : input.alignment,
    enablePBR: input.pbr,
    bake: input.bake,
    textureFast: input.fast,
    delight: input.delight,
    partNames: input.part,
    textureSeed: input.seed,
  }
}

function parseTextureViews(values: string[] | undefined): Partial<Record<TextureViewSlot, string>> | undefined {
  if (!values?.length) return undefined
  const views: Partial<Record<TextureViewSlot, string>> = {}
  for (const value of values) {
    const at = value.indexOf('=')
    const side = (at > 0 ? value.slice(0, at) : '').trim().toLowerCase() as TextureViewSlot
    const source = at > 0 ? value.slice(at + 1).trim() : ''
    if (!TEXTURE_VIEW_SLOTS.includes(side) || !source) {
      throw usageError(`--view "${value}" should look like front=./front.png (sides: ${TEXTURE_VIEW_SLOTS.join(', ')}).`)
    }
    views[side] = source
  }
  return views
}

async function referenceSource(value: string): Promise<{ data: string; contentType: string } | { sourcePostId: number }> {
  const library = /^image:(\d+)$/.exec(value)?.[1]
  if (library) return { sourcePostId: Number(library) }
  if (isUrl(value)) {
    const response = await fetch(value)
    if (!response.ok) throw usageError(`Could not fetch ${value}.`)
    return { data: toBase64(new Uint8Array(await response.arrayBuffer())), contentType: response.headers.get('content-type')?.split(';')[0] ?? 'image/png' }
  }
  return inlinePicture(value)
}

async function thumbnailSource(client: ZettaClient, source: string): Promise<{ data: string; contentType: string }> {
  if (!/^\d+$/.test(source)) throw usageError('With --prompt and no --reference, the source must be a library asset (its thumbnail is the starting picture).')
  const { generation } = await client.generations.get(Number(source))
  if (!generation.thumbnailURL) throw usageError(`#${source} has no thumbnail; give --reference too.`)
  const response = await fetch(generation.thumbnailURL)
  if (!response.ok) throw usageError(`Could not fetch #${source}'s thumbnail; give --reference too.`)
  return { data: toBase64(new Uint8Array(await response.arrayBuffer())), contentType: response.headers.get('content-type')?.split(';')[0] ?? 'image/png' }
}

export const refineRig = defineCommand({
  path: ['refine', 'rig'],
  summary: 'Add a skeleton so the model can be animated.',
  description: [
    'Not sure which --rig-type? Run `zetta asset rig-check <id>` first; others is for a creature none of the named bodies describe.',
    'A humanoid (biped) can be written in another skeleton naming with --rig-spec: mixamo, unity (Humanoid), unreal (UE5 Mannequin), vrm (VRM 1.0) or actorcore.',
    'The rigged model comes back as GLB. Animate it next with `zetta refine animate`.',
  ].join('\n'),
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    rigType: z.enum(RIG_TYPES).optional().describe(`Body plan: ${RIG_TYPES.join(', ')} (default biped).`),
    rigSpec: z.enum(RIG_SPECS).optional().describe(`Skeleton naming for a biped: ${RIG_SPECS.join(', ')} (default standard).`),
  }),
  examples: ['zetta refine rig 1234 --rig-type quadruped --yes --out .', 'zetta refine rig 1234 --rig-spec unreal --dry-run'],
  async run(ctx, input) {
    return runRefine(ctx, 'rig', input, pick({ rigType: input.rigType, rigSpec: input.rigSpec }))
  },
  text: renderJob,
})

/** What each body takes, one line each, for help text and refusals. */
const BODY_ANIMATIONS = [
  'humanoid (biped): idle, walk, run, jump, climb, dive, slash, shoot, hurt, fall, turn',
  'quadruped, hexapod, octopod: walk · serpentine, aquatic: march · avian, others: none yet',
]

/**
 * The model must carry an Auto Rig skeleton that takes these animations. The server says the same
 * before it charges; asking here first spares the quote. An older server that does not report the
 * rig is left to decide.
 */
function checkAnimatable(source: ResolvedSource, animations: readonly string[]): void {
  const generation = source.generation
  if (!generation || generation.rig === undefined) return
  const id = generation.id
  const rig = generation.rig
  if (generation.selectedFeature === 'outfit') {
    throw new ZettaError({
      code: 'DRESSED_MODEL',
      message: `#${id} is dressed, and the animations would come back without its clothes. Animate the body first, then dress it on the website.`,
      details: { id },
      status: 400,
    })
  }
  if (rig === null) {
    throw new ZettaError({
      code: 'RIG_REQUIRED',
      message: `#${id} has no Auto Rig skeleton. Rig it first: zetta refine rig ${id} (then animate the rigged model it makes).`,
      details: { id },
      status: 409,
    })
  }
  if (rig.blocked === 'rig_outdated') {
    throw new ZettaError({
      code: 'RIG_REQUIRED',
      message: `#${id} was rigged before the rig engine changed (2026-10-22), and animations need a newer rig. Rig it again: zetta refine rig ${id}.`,
      details: { id, rig },
      status: 409,
    })
  }
  if (rig.blocked === 'added_parts') {
    throw new ZettaError({
      code: 'ADDED_PARTS',
      message: `Other models were added to #${id}, and the animations would come back without them. Animate it on the website.`,
      details: { id, rig },
      status: 400,
    })
  }
  const takes = ANIMATIONS_FOR[rig.type as RigType] ?? []
  if (rig.blocked === 'no_animations' || takes.length === 0) {
    throw new ZettaError({
      code: 'ANIMATION_DOES_NOT_FIT',
      message: `#${id} is rigged as ${rig.type}, a body with no animations yet.`,
      details: { id, rig },
      status: 400,
    })
  }
  const unfit = animations.filter((name) => !(takes as readonly string[]).includes(name))
  if (unfit.length > 0) {
    throw new ZettaError({
      code: 'ANIMATION_DOES_NOT_FIT',
      message: `${unfit.join(', ')} ${unfit.length === 1 ? 'does' : 'do'} not fit #${id}, rigged as ${rig.type}. It takes: ${takes.join(', ')}.`,
      details: { id, rig, takes },
      status: 400,
    })
  }
}

export const refineAnimate = defineCommand({
  path: ['refine', 'animate'],
  summary: 'Put one to five animations on a model rigged with Auto Rig. Each animation is charged.',
  description: [
    'The model must be one rigged with `zetta refine rig` (or an animation of one); the same plans as Auto Rig. What it takes depends on the body it was rigged as:',
    ...BODY_ANIMATIONS.map((line) => `  ${line}`),
    'Every clip comes back in one new model. `zetta asset get <id>` shows a model’s rig. A dressed character, or one with other models added to it, is animated on the website.',
  ].join('\n'),
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    source: z.string().describe('The rigged model: an asset id.'),
    animation: z
      .array(z.string())
      .min(1)
      .describe(`One to ${MAX_ANIMATIONS_PER_RUN} animations (repeat the flag, or separate with commas): ${ANIMATION_IDS.join(', ')}.`),
    inPlace: z.boolean().optional().describe('Keep the model on the spot: no forward travel in the file.'),
    fileFormat: z.enum(RIG_OUT_FORMATS).optional().describe('What the animated model comes back as: glb (default) or fbx.'),
  }),
  examples: [
    'zetta refine animate 1234 --animation walk --animation run --yes --out .',
    'zetta refine animate 1234 --animation idle,walk,jump --in-place --file-format fbx --dry-run',
  ],
  async run(ctx, input) {
    if (!/^\d+$/.test(input.source)) throw usageError('An animation runs on one of your models rigged with Auto Rig: give its asset id.')
    const animations = [...new Set(input.animation.flatMap((value) => value.split(',')).map((name) => name.trim().toLowerCase()).filter(Boolean))]
    const unknown = animations.filter((name) => !(ANIMATION_IDS as readonly string[]).includes(name))
    if (unknown.length > 0) throw usageError(`${unknown.join(', ')} ${unknown.length === 1 ? 'is' : 'are'} not an animation. Choose from: ${ANIMATION_IDS.join(', ')}.`)
    if (animations.length === 0) throw usageError('Name at least one --animation, such as walk.')
    if (animations.length > MAX_ANIMATIONS_PER_RUN) throw usageError(`At most ${MAX_ANIMATIONS_PER_RUN} animations in one run; this asks for ${animations.length}.`)
    return runRefine(
      ctx,
      'animate',
      input,
      pick({ animations, animateInPlace: input.inPlace, animationOutFormat: input.fileFormat }),
      { checkSource: (source) => checkAnimatable(source, animations) },
    )
  },
  text: renderJob,
})

export const refineConvert = defineCommand({
  path: ['refine', 'convert'],
  summary: 'Convert to FBX, USDZ, OBJ, STL, 3MF or glTF on the server, with optional clean-up.',
  description: 'For a quick, free GLB → OBJ/STL on your own machine, use `zetta asset export`. Geometry or texture options switch to the advanced (pricier) tier.',
  kind: 'spend',
  positionals: [{ name: 'source', required: true }],
  input: z.object({
    ...common,
    to: z.string().describe(`Target format: ${CONVERT_FORMATS.join(', ')} (any case).`),
    quad: z.boolean().optional().describe('Quad topology.'),
    symmetry: z.boolean().optional().describe('Force symmetry.'),
    faces: z.number().int().positive().optional().describe('Face limit: 1,000–1,000,000, or up to 150,000 with --quad.'),
    flattenBottom: z.boolean().optional().describe('Flatten the base (for printing or placing).'),
    flattenThreshold: z.number().optional().describe('How much of the base to flatten.'),
    textureSize: z.number().int().min(128).max(4096).optional().describe('Texture size in pixels (128–4096).'),
    textureFormat: z.string().optional().describe(`Texture image format: ${CONVERT_TEXTURE_FORMATS.join(', ')} (any case).`),
    packUv: z.boolean().optional().describe('Pack UVs.'),
    vertexColors: z.boolean().optional().describe('Export vertex colours.'),
    pivotBottom: z.boolean().optional().describe('Put the pivot at the bottom centre.'),
    scale: z.number().positive().optional().describe('Scale factor.'),
    withAnimation: z.boolean().optional().describe('Keep animation.'),
    inPlace: z.boolean().optional().describe('Animate in place.'),
    orientation: z.enum(CONVERT_ORIENTATIONS).optional().describe('Forward axis.'),
    fbxPreset: z.enum(FBX_PRESETS).optional().describe('FBX preset for a target app.'),
  }),
  examples: ['zetta refine convert 1234 --to usdz --yes --out .', 'zetta refine convert 1234 --to fbx --fbx-preset blender --dry-run'],
  async run(ctx, input) {
    const to = input.to.toUpperCase()
    if (!(CONVERT_FORMATS as readonly string[]).includes(to)) throw usageError(`--to must be one of: ${CONVERT_FORMATS.join(', ')}.`)
    const textureFormat = input.textureFormat?.toUpperCase().replace(/^JPG$/, 'JPEG').replace(/^EXR$/, 'OPEN_EXR').replace(/^TGA$/, 'TARGA')
    if (textureFormat && !(CONVERT_TEXTURE_FORMATS as readonly string[]).includes(textureFormat)) {
      throw usageError(`--texture-format must be one of: ${CONVERT_TEXTURE_FORMATS.join(', ')}.`)
    }
    return runRefine(ctx, 'convert', input, pick({
      outputFormat: to,
      quad: input.quad,
      forceSymmetry: input.symmetry,
      faceLimit: input.faces,
      flattenBottom: input.flattenBottom,
      flattenBottomThreshold: input.flattenThreshold,
      textureSize: input.textureSize,
      textureFormat,
      packUv: input.packUv,
      exportVertexColors: input.vertexColors,
      pivotToCenterBottom: input.pivotBottom,
      scaleFactor: input.scale,
      withAnimation: input.withAnimation,
      animateInPlace: input.inPlace,
      exportOrientation: input.orientation,
      fbxPreset: input.fbxPreset,
    }))
  },
  text: renderJob,
})

export const refineCommands = [refineRetopo, refineSegment, refineUv, refineTexture, refineRig, refineAnimate, refineConvert]
