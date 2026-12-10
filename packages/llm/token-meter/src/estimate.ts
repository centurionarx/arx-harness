/**
 * Heuristic token pricing shared by the meter service and the pure projection
 * units, so every surface prices identical content to identical numbers.
 * Text, tool, and envelope content use a fixed character density; images use
 * the configured {@link ImagePricing}.
 *
 * @module @arx-ai/arx-token-meter/estimate
 */

import type { ContentBlock, ImageBlock, Message } from '@arx-ai/arx-llm'
import type { EpochHeader } from '@arx-ai/arx-session'
import type { ImagePricing } from './types.ts'

/** Fixed text-density estimate used until exact tokenization is needed. */
const CHARS_PER_TOKEN = 4

/** Per-block structural overhead for JSON framing and type tags. */
const BLOCK_OVERHEAD = 4

/** Role-field framing overhead added to every priced message. */
export const ROLE_OVERHEAD = 4

/**
 * Price one image by its intrinsic dimensions: one token per square patch,
 * capped so that an image larger than any request version still prices at
 * the size a provider accepts.
 * @param image - durable image reference carrying intrinsic dimensions.
 * @param pricing - resolved image pricing.
 * @returns capped patch tokens without block overhead.
 */
export function estimateImage(image: ImageBlock['attachment'], pricing: ImagePricing): number {
  const patches = Math.ceil(image.width / pricing.patchPixels)
    * Math.ceil(image.height / pricing.patchPixels)
  return Math.min(patches, pricing.maxTokens)
}

/**
 * Price content blocks recursively under the heuristic.
 * @param blocks - content blocks to price without mutation.
 * @param pricing - resolved image pricing.
 * @returns heuristic tokens including per-block structural overhead.
 */
export function estimateContent(blocks: readonly ContentBlock[], pricing: ImagePricing): number {
  let tokens = 0
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
      case 'reasoning':
        tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        break
      case 'tool-call':
        tokens += Math.ceil(block.name.length / CHARS_PER_TOKEN)
          + Math.ceil(block.arguments.length / CHARS_PER_TOKEN)
          + BLOCK_OVERHEAD
        break
      case 'image':
        tokens += estimateImage(block.attachment, pricing) + BLOCK_OVERHEAD
        break
      case 'tool-result':
        tokens += estimateContent(block.content, pricing) + BLOCK_OVERHEAD
        break
      default:
        // ContentBlockMap is merge-extensible; unknown blocks retain a
        // conservative structural JSON price under the fixed heuristic.
        tokens += BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block).length / CHARS_PER_TOKEN)
    }
  }
  return tokens
}

/**
 * Heuristically price one model-visible message.
 * @param message - message to price without mutation.
 * @param pricing - resolved image pricing.
 * @returns content and role-framing tokens under the heuristic.
 */
export function estimateMessage(message: Message, pricing: ImagePricing): number {
  return estimateContent(message.content, pricing) + ROLE_OVERHEAD
}

/**
 * Price the system-prompt part of a canonical request envelope.
 * @param header - canonical envelope, or undefined before any request.
 * @returns heuristic system-prompt tokens; 0 when absent.
 */
export function estimateSystemTokens(header: EpochHeader | undefined): number {
  if (header?.system === undefined) return 0
  return Math.ceil(header.system.length / CHARS_PER_TOKEN) + ROLE_OVERHEAD
}

/**
 * Price the tool-schema part of a canonical request envelope.
 * @param header - canonical envelope, or undefined before any request.
 * @returns heuristic tool-schema tokens; 0 when absent or empty.
 */
export function estimateToolsTokens(header: EpochHeader | undefined): number {
  if (header?.tools === undefined || header.tools.length === 0) return 0
  return Math.ceil(JSON.stringify(header.tools).length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}

/**
 * Price the complete non-surface request envelope.
 * @param header - canonical envelope, or undefined before any request.
 * @returns heuristic system plus tool tokens.
 */
export function estimateHeader(header: EpochHeader | undefined): number {
  return estimateSystemTokens(header) + estimateToolsTokens(header)
}
