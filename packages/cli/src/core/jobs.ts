import {
  ANIMATIONS_FOR,
  assertSucceeded,
  fileFormat,
  selectResultFiles,
  ZettaError,
  type Generation,
  type GenerationDetail,
  type Quote,
  type QuoteRequest,
  type RigBlocked,
  type RigType,
  type ZettaClient,
} from '@zetta3d/sdk'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import type { Context } from './context'
import { parseDuration } from './define'
import { usageError } from './errors'
import { downloadTo, requireDir, targetPath } from './local-files'
import { authorizeSpend, refundBudget, type SpendFlags } from './spend'

const ENGINE_LABELS: Record<string, string> = {
  n1: 'Zetta N1',
  n2: 'Zetta N2',
  n25: 'Zetta N2.5',
  n3: 'Zetta N3',
  np1: 'Zetta Np1',
  np15: 'Zetta Np1.5',
  r1: 'Zetta R1',
  zs2: 'Zetta Splat 2',
  zs21: 'Zetta Splat 2.1',
}

const FEATURE_LABELS: Record<string, string> = {
  img23d: 'image to 3D',
  txt23d: 'text to 3D',
  multiView23d: 'multi-view to 3D',
  retopology: 'retopology',
  segmentation: 'segmentation',
  smartSegmentation: 'smart segmentation',
  uvUnwrap: 'Smart UV',
  retexture: 'texturing',
  autoRigging: 'auto rig',
  convertFormat: 'format conversion',
  upload: 'upload',
  imageToSplat: 'splat',
  worldSplatExport: 'world splat export',
  worldMeshExport: 'world mesh export',
  worldColliderExport: 'world collider export',
  animation: '3D animation',
  outfit: 'outfit',
}

export function engineLabel(id: string | null | undefined): string | null {
  if (!id) return null
  return ENGINE_LABELS[id] ?? id
}

export function featureLabel(code: string | null | undefined): string | null {
  if (!code) return null
  return FEATURE_LABELS[code] ?? code
}

export interface AssetSummary {
  id: number
  status: string
  kind: string | null
  engine: string | null
  engineLabel: string | null
  title: string | null
  tags: string[]
  availability: string
  prompt: string | null
  error: string | null
  files: Array<{ key: string; format: string; bytes: number | null; label: string | null }>
  thumbnailUrl: string | null
  pipelineRunId: number | null
  /**
   * The Auto Rig skeleton it carries: its body, why it cannot be animated (null when it can), and the
   * animations `zetta refine animate` puts on it. Null when it has none; absent from an older server.
   */
  rig?: { type: string; blocked: RigBlocked | null; animations: string[] } | null
  createdAt: string
  updatedAt: string
  shareUrl?: string
}

/** The stable, compact shape of an asset that commands print and agents read. */
export function summarizeAsset(generation: Generation, siteUrl?: string): AssetSummary {
  const summary: AssetSummary = {
    id: generation.id,
    status: generation.status,
    kind: generation.selectedFeature ?? null,
    engine: generation.selectedModel ?? null,
    engineLabel: engineLabel(generation.selectedModel),
    title: generation.title ?? null,
    tags: generation.tags ?? [],
    availability: generation.availability,
    prompt: generation.inputPrompt ?? null,
    error: generation.errorMessage ?? null,
    files: (generation.result?.files ?? []).map((file) => ({
      key: file.key,
      format: fileFormat(file),
      bytes: file.bytes ?? null,
      label: file.label ?? null,
    })),
    thumbnailUrl: generation.thumbnailURL ?? null,
    pipelineRunId: generation.pipelineRunId ?? null,
    ...(generation.rig === undefined
      ? {}
      : {
          rig: generation.rig
            ? {
                type: generation.rig.type,
                blocked: generation.rig.blocked,
                animations: generation.rig.blocked ? [] : [...(ANIMATIONS_FOR[generation.rig.type as RigType] ?? [])],
              }
            : null,
        }),
    createdAt: generation.createdAt,
    updatedAt: generation.updatedAt,
  }
  if (siteUrl && generation.availability === 'public') summary.shareUrl = new URL(`/view/${generation.id}`, siteUrl).toString()
  return summary
}

export interface WaitFlags {
  wait?: boolean
  timeout?: string
  out?: string
  download?: boolean
}

export interface DownloadedFile {
  path: string
  format: string
  bytes: number
  /** The stored file it came from; null for an outfit, which is not one of the model's own files. */
  key: string | null
}

export interface JobOutcome {
  id: number
  status: string
  credits: number
  charged: boolean
  queuePosition?: number | null
  asset: AssetSummary
  files?: DownloadedFile[]
  next?: string
}

export interface DryRunOutcome {
  dryRun: true
  credits: number
  lines: Quote['lines']
  request: Record<string, unknown>
}

export interface WaitPlan {
  wait: boolean
  timeoutMs: number | undefined
  /** The folder to download into when the job is done; none means no download. */
  out: string | undefined
  /** True when the download comes from the download.auto setting rather than --out. */
  auto: boolean
  /** Formats from the download.formats setting (automatic downloads only). */
  formats?: string[]
}

/**
 * Resolves --wait/--timeout/--out/--download and the settings into one decision.
 * --out and --download always wait. Otherwise an automatic download waits too, unless --no-wait.
 */
export function waitPlan(ctx: Context, flags: WaitFlags): WaitPlan {
  const timeoutMs = parseDuration(flags.timeout)
  if (Number.isNaN(timeoutMs)) throw usageError(`--timeout "${flags.timeout}" is not a duration (try 90s, 10m or 1h).`)
  if (flags.out) return { wait: true, timeoutMs, out: resolve(ctx.cwd, flags.out), auto: false }
  const auto = flags.wait === false && flags.download === undefined ? undefined : ctx.autoDownload(flags.download)
  if (auto) return { wait: true, timeoutMs, out: auto.dir, auto: true, ...(auto.formats ? { formats: auto.formats } : {}) }
  return { wait: flags.wait ?? ctx.config.file.defaults?.wait ?? false, timeoutMs, out: undefined, auto: false }
}

/**
 * The shared path of every paid 3D job: quote → spend guard → create → (wait → download).
 */
export async function runPaidJob(
  ctx: Context,
  client: ZettaClient,
  job: {
    what: string
    request: Record<string, unknown>
    quote: QuoteRequest
    /** How many times the quoted price is charged: once per animation on an animation run. */
    quoteTimes?: number
    flags: SpendFlags & WaitFlags & { idempotencyKey?: string }
    formats?: string[]
    /** Runs after the spend is approved and before submitting: uploads, picture generation. Returns the final request. */
    prepare?: () => Promise<Record<string, unknown>>
  },
): Promise<JobOutcome | DryRunOutcome> {
  const plan = waitPlan(ctx, job.flags)
  ctx.out.progress({ stage: 'quote', message: 'Checking the price…' })
  const quote = timesQuote(await client.catalog.quote(job.quote), job.quoteTimes)
  const decision = await authorizeSpend(ctx, quote, job.flags, job.what)
  if (!decision.go) return { dryRun: true, credits: quote.credits, lines: quote.lines, request: job.request }

  let created
  try {
    const request = job.prepare ? await job.prepare() : job.request
    ctx.out.progress({ stage: 'submit', message: `Starting ${job.what}…` })
    created = await client.generations.create(request, job.flags.idempotencyKey)
  } catch (error) {
    refundBudget(ctx, quote.credits)
    throw error
  }
  if (!created.charged) refundBudget(ctx, quote.credits)
  if (created.charged && created.quote.credits > quote.credits) {
    ctx.out.warn(`The job was charged ${created.quote.credits} credits; the quote said ${quote.credits}.`)
  }

  let detail: GenerationDetail = { generation: created.generation, queuePosition: null }
  if (plan.wait) detail = await waitForAsset(ctx, client, created.generation.id, plan.timeoutMs)

  const outcome: JobOutcome = {
    id: detail.generation.id,
    status: detail.generation.status,
    credits: created.quote.credits,
    charged: created.charged,
    queuePosition: detail.queuePosition,
    asset: summarizeAsset(detail.generation, ctx.profile.siteUrl),
  }
  if (!plan.wait) {
    outcome.next = `zetta asset wait ${outcome.id}`
    return outcome
  }
  assertSucceeded(detail.generation)
  if (plan.out && !plan.auto) outcome.files = await downloadAsset(ctx, client, detail.generation, plan.out, { formats: job.formats })
  if (plan.out && plan.auto) {
    const result = await downloadFinished(ctx, client, detail.generation, plan.out, job.formats ?? plan.formats)
    outcome.files = result.files
    if (result.next) outcome.next = result.next
  }
  return outcome
}

/**
 * A quote charged `times` times: the server bills one line per animation, and its quote route prices
 * a code once (it refuses one given twice), so the line is repeated here as the charge repeats it.
 */
export function timesQuote<T extends { credits: number; lines: Array<{ credits: number }> }>(quote: T, times: number | undefined): T {
  if (!times || times <= 1) return quote
  return { ...quote, credits: quote.credits * times, lines: Array.from({ length: times }, () => quote.lines).flat() }
}

/**
 * An automatic download. It never fails a job that already finished: a problem (no file in the
 * chosen formats, a network error) becomes a warning and a `next` step to download it later.
 */
export async function downloadFinished(
  ctx: Context,
  client: ZettaClient,
  generation: Generation,
  dir: string,
  formats: string[] | undefined,
): Promise<{ files: DownloadedFile[]; next?: string }> {
  try {
    return { files: await downloadAsset(ctx, client, generation, dir, formats?.length ? { formats } : {}) }
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    const reason = error instanceof Error ? error.message : String(error)
    ctx.out.warn(`#${generation.id} is done but was not downloaded: ${reason}`)
    return { files: [], next: `zetta asset download ${generation.id}` }
  }
}

/** Waits for an asset with progress events; throws WAIT_TIMEOUT (job untouched) when time runs out. */
export async function waitForAsset(ctx: Context, client: ZettaClient, id: number, timeoutMs: number | undefined): Promise<GenerationDetail> {
  let last = ''
  return client.generations.wait(id, {
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    onUpdate: ({ generation, queuePosition }) => {
      const key = `${generation.status}:${queuePosition ?? ''}`
      if (key === last) return
      last = key
      const position = queuePosition ? ` (position ${queuePosition} in the queue)` : ''
      ctx.out.progress({ stage: 'wait', message: `#${id} is ${generation.status}${position}`, id, status: generation.status, queuePosition })
    },
  })
}

/** Downloads an asset's result files into `dir` with fresh signed links. */
export async function downloadAsset(
  ctx: Context,
  client: ZettaClient,
  generation: Generation,
  dir: string,
  options: { formats?: string[]; primary?: boolean; overwrite?: boolean } = {},
): Promise<DownloadedFile[]> {
  const files = selectResultFiles(generation, options)
  if (!files.length) {
    const available = [...new Set((generation.result?.files ?? []).map(fileFormat))]
    throw new ZettaError({
      code: 'GEN3D_NO_FILES',
      message: options.formats?.length
        ? `#${generation.id} has no ${options.formats.join('/')} file. It has: ${available.join(', ') || 'nothing yet'}.`
        : `#${generation.id} has no files to download yet.`,
      details: { id: generation.id, available },
    })
  }
  const folder = requireDir(resolve(ctx.cwd, dir))
  const saved: DownloadedFile[] = []
  for (const file of files) {
    const name = `${generation.id}-${file.key.split('/').pop() ?? 'file'}`
    const path = targetPath(folder, name, options.overwrite)
    ctx.out.progress({ stage: 'download', message: `Downloading ${name}…`, id: generation.id, key: file.key })
    const link = await client.generations.downloadLink(generation.id, file.key)
    const bytes = await downloadTo(link.url, path, ctx.signal)
    saved.push({ path, format: fileFormat(file), bytes, key: file.key })
  }
  // `primary` promises one file, and nothing beside it.
  if (!options.primary) saved.push(...(await downloadOutfit(ctx, client, generation, saved, options.overwrite)))
  return saved
}

/** The formats an outfit goes with: the ones that keep the skeleton and the garments' names. */
const OUTFIT_FORMATS = ['glb', 'fbx']

/**
 * A dressed character's outfit, saved beside its model as `<model>.outfit.json`: how its cloth moves.
 * The Unity plugin and `z3d zetta import` find it by that name. The model is good without it, so a
 * problem here is a warning and never fails the download.
 */
async function downloadOutfit(ctx: Context, client: ZettaClient, generation: Generation, models: DownloadedFile[], overwrite = false): Promise<DownloadedFile[]> {
  if (generation.selectedFeature !== 'outfit') return []
  const stems = [...new Set(models.filter((m) => OUTFIT_FORMATS.includes(m.format)).map((m) => m.path.replace(/\.[^./\\]+$/, '')))]
  if (!stems.length) return []
  let text: string
  try {
    const config = await client.outfits.byAsset(generation.id)
    if (!config) return []
    text = `${JSON.stringify(config, null, 2)}\n`
  } catch (error) {
    if (ctx.signal?.aborted) throw error
    ctx.out.warn(`#${generation.id} is dressed, but its outfit (how the cloth moves) could not be downloaded: ${error instanceof Error ? error.message : String(error)}`)
    return []
  }
  return stems.flatMap((stem) => {
    const path = `${stem}.outfit.json`
    if (existsSync(path) && !overwrite) {
      if (readFileSync(path, 'utf8') !== text) ctx.out.warn(`Kept the ${basename(path)} that was already there. Use --overwrite to replace it.`)
      return []
    }
    writeFileSync(path, text)
    return [{ path, format: 'outfit', bytes: Buffer.byteLength(text), key: null }]
  })
}

export function renderJob(outcome: JobOutcome | DryRunOutcome): string {
  if ('dryRun' in outcome) {
    const lines = outcome.lines.map((line) => `  ${line.label.padEnd(32)} ${String(line.credits).padStart(5)}`)
    return [`Price: ${outcome.credits} credits (nothing was spent)`, ...lines].join('\n')
  }
  const head = `#${outcome.id} · ${outcome.asset.kind ? featureLabel(outcome.asset.kind) : 'job'}${outcome.asset.engineLabel ? ` · ${outcome.asset.engineLabel}` : ''}`
  const lines = [`${head}`, `  status:  ${outcome.status}${outcome.queuePosition ? ` (queue position ${outcome.queuePosition})` : ''}`]
  lines.push(`  credits: ${outcome.credits}${outcome.charged ? '' : ' (already charged earlier — this was a retry)'}`)
  for (const file of outcome.files ?? []) lines.push(`  saved:   ${file.path}`)
  if (outcome.next) lines.push(`  next:    ${outcome.next}`)
  return lines.join('\n')
}
