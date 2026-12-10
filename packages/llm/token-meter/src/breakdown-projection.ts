/**
 * Pure fold for the heuristic context-composition projection: system prompt
 * and tool schemas from the newest request envelope, conversation from the
 * live surface. Prices with the same shared estimator as the meter service,
 * so the three figures match `measure()`'s heuristic vocabulary exactly.
 */

import { z } from 'zod'
import { canonicalHeader } from '@arx-ai/arx-session'
import type { ProjectionDefinition } from '@arx-ai/arx-session-projection'
import { estimateSystemTokens, estimateToolsTokens } from './estimate.ts'
import { addSurfaceDelta, foldSurfaceProjection } from './surface-projection.ts'
import type { ImagePricing } from './types.ts'
// Import for the `contextBreakdown` SessionProjectionStateMap key merge.
import type {} from './projection.ts'

declare module '@arx-ai/arx-session-projection/types' {
  interface SessionProjectionStateMap {
    contextBreakdown: ContextBreakdownState
  }
}

/** Non-negative integer token count (the shared figure shape). */
const tokenCount = z.number().int().nonnegative()

/** The context-breakdown state schema and source of its inferred type. */
const contextBreakdownStateSchema = z.object({
  systemTokens: tokenCount,
  toolsTokens: tokenCount,
  messageTokens: tokenCount,
  claim: z.object({
    start: tokenCount,
    end: tokenCount,
    tokens: tokenCount,
  }).optional(),
}).strict()
type ContextBreakdownState = z.infer<typeof contextBreakdownStateSchema>

/** The unit definition with its required wire projection. */
type WiredDefinition = ProjectionDefinition<'contextBreakdown', ContextBreakdownState>
  & { wire: NonNullable<ProjectionDefinition<'contextBreakdown', ContextBreakdownState>['wire']> }

const breakdownSchema = z.object({
  systemTokens: tokenCount,
  toolsTokens: tokenCount,
  messageTokens: tokenCount,
}).strict()

/**
 * Token-meter's context-composition projection unit.
 *
 * Envelope figures are last-wins per `request/header`; the message figure
 * rides {@link foldSurfaceProjection} — the same O(1) fold the occupancy
 * projection uses — so fully metered logs equal `measure().surfaceTokens` at
 * every event boundary and compaction shrinks the figure by its logged shadow
 * price. A replacement without a claim preserves the previous total. The
 * state is a fixed handful of numbers, so the persisted checkpoint stays
 * O(1) over the session's life.
 * @param pricing - the measurement service's resolved image pricing.
 * @returns the unit definition pricing surface content with `pricing`.
 */
export function createContextBreakdownProjectionDefinition(pricing: ImagePricing): WiredDefinition {
  return {
    key: 'contextBreakdown',
    stateVersion: 3,
    stateSchema: contextBreakdownStateSchema,
    init: () => ({ systemTokens: 0, toolsTokens: 0, messageTokens: 0 }),
    apply: (state, event) => {
      const fold = foldSurfaceProjection(state.claim, event, pricing)
      let systemTokens = state.systemTokens
      let toolsTokens = state.toolsTokens
      if (event.type === 'request/header') {
        const header = canonicalHeader(event.data.header)
        systemTokens = estimateSystemTokens(header)
        toolsTokens = estimateToolsTokens(header)
      }
      if (systemTokens === state.systemTokens
        && toolsTokens === state.toolsTokens
        && fold.deltaTokens === 0
        && fold.claim === undefined
        && state.claim === undefined) return state
      return {
        systemTokens,
        toolsTokens,
        messageTokens: addSurfaceDelta(state.messageTokens, fold.deltaTokens),
        ...fold.claim === undefined ? {} : { claim: fold.claim },
      }
    },
    wire: {
      viewSchema: breakdownSchema,
      view: ({ systemTokens, toolsTokens, messageTokens }) => ({ systemTokens, toolsTokens, messageTokens }),
    },
  }
}
