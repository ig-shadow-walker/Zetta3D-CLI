import type { Transport } from '../transport'

/**
 * How a dressed character's garments move: the file the website's Outfit tab saves with the model
 * (`<model>.outfit.json`), read by the Unity plugin and by games. Only the fields every version has.
 */
export interface OutfitConfig {
  format: 'zetta-outfit'
  version: number
  metersPerUnit: number
  garments: Array<{ mesh: string; attach: 'rigid' | 'skinned' | 'cloth'; [key: string]: unknown }>
  [key: string]: unknown
}

/** Whether a value is an outfit config this format describes. */
export function isOutfitConfig(value: unknown): value is OutfitConfig {
  if (!value || typeof value !== 'object') return false
  const config = value as Partial<OutfitConfig>
  return config.format === 'zetta-outfit' && Array.isArray(config.garments)
}

export class Outfits {
  constructor(private readonly transport: Transport) {}

  /** The outfit saved with one of your models; undefined when it has none. */
  async byAsset(id: number): Promise<OutfitConfig | undefined> {
    const { config } = await this.transport.request<{ config: unknown }>('GET', `/outfits/by-post/${id}`)
    return isOutfitConfig(config) ? config : undefined
  }
}
