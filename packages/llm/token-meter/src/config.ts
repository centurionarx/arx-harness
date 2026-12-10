/**
 * Configuration resolution for the token meter's image pricing.
 *
 * @module @arx-ai/arx-token-meter/config
 */

import { deepFreeze } from '@arx-ai/arx-llm'
import type { ImagePricing, TokenMeterConfig } from './types.ts'

/**
 * Default image pricing: one token per 28x28-pixel patch, capped at 1568
 * tokens, the standard-resolution figures in the Claude vision documentation
 * (https://platform.claude.com/docs/en/build-with-claude/vision).
 */
export const DEFAULT_IMAGE_PRICING: ImagePricing = deepFreeze({
  patchPixels: 28,
  maxTokens: 1568,
})

const CONFIG_KEYS: ReadonlySet<string> = new Set(['imagePatchPixels', 'imageMaxTokens'])

/**
 * Resolve and validate the token-meter configuration.
 * @param config - raw plugin configuration.
 * @returns detached immutable image pricing.
 * @throws when a key is unknown or a value is not a positive integer.
 */
export function resolveConfig(config: TokenMeterConfig = {}): ImagePricing {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`TokenMeterConfig: unknown key "${key}" (allowed: imagePatchPixels, imageMaxTokens)`)
    }
  }
  const pricing: ImagePricing = {
    patchPixels: config.imagePatchPixels ?? DEFAULT_IMAGE_PRICING.patchPixels,
    maxTokens: config.imageMaxTokens ?? DEFAULT_IMAGE_PRICING.maxTokens,
  }
  assertPositiveInteger('imagePatchPixels', pricing.patchPixels)
  assertPositiveInteger('imageMaxTokens', pricing.maxTokens)
  return deepFreeze(pricing)
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`TokenMeterConfig: ${name} (${value}) must be a positive integer`)
  }
}
