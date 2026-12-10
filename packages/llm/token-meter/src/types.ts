/**
 * Public configuration and measurement vocabulary for replay token metering.
 *
 * @module @arx-ai/arx-token-meter/types
 */

import type { TokenUsage } from '@arx-ai/arx-llm'

export type { ContextBreakdownProjection, ContextPressureProjection, TokenUsageProjection } from './projection.ts'

/**
 * Token-meter plugin configuration. Only image pricing is configurable; text,
 * tool, and envelope pricing keep the fixed character-density heuristic.
 */
export interface TokenMeterConfig {
  /** Edge length in pixels of the square image patch priced as one token; a positive integer, default 28. */
  imagePatchPixels?: number
  /** Upper bound in tokens on one image's patch price; a positive integer, default 1568. */
  imageMaxTokens?: number
}

/** Validated image pricing resolved from {@link TokenMeterConfig}. */
export interface ImagePricing {
  /** Edge length in pixels of the square patch priced as one token. */
  readonly patchPixels: number
  /** Upper bound in tokens on one image's patch price. */
  readonly maxTokens: number
}

/** The baseline from which a signed surface delta produces current pressure. */
export type TokenMeasurementBaseline =
  | { readonly kind: 'none'; readonly tokens: 0 }
  | { readonly kind: 'estimated'; readonly tokens: number }
  | { readonly kind: 'usage'; readonly tokens: number; readonly usage: Readonly<TokenUsage> }

/** Detached immutable request-pressure and surface snapshot at one consumed log revision. */
export interface TokenMeasurement {
  /** Number of durable events consumed; equal to the next unread event seq. */
  readonly logRevision: number
  /** Provider or heuristic anchor used for this measurement. */
  readonly baseline: TokenMeasurementBaseline
  /** Signed repricing of current surface content relative to the baseline anchor. */
  readonly surfaceDeltaTokens: number
  /** Non-negative current request-and-response pressure. */
  readonly totalTokens: number
  /** Total heuristic tokens across the current surface. */
  readonly surfaceTokens: number
  /** Current surface nodes in positional head-to-tail order. */
  readonly nodes: readonly TokenSurfaceNode[]
}

/** One token-priced node in the current ordered session surface. */
export interface TokenSurfaceNode {
  /** Durable sequence number of the surface event. */
  readonly seq: number
  /** Heuristic tokens for the exact message projected by this node. */
  readonly tokens: number
}
