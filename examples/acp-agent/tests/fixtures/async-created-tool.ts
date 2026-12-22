/**
 * Loader fixture that installs an agent-scoped tool asynchronously from
 * `agent/created`, after its first prompt was queued.
 * @module async-created-tool
 */

import type { Context } from '@arx-ai/cordis'
import type {} from '@arx-ai/arx-agent'
import { defineTool } from '@arx-ai/arx-tools'

/** Fixture plugin name. */
export const name = 'async-created-tool'

/** Services the fixture registers through. */
export const inject = ['tools']

/**
 * Hold the installation until the event-loop turn after the first prompt is
 * queued, so the tool always arrives after the driver opened the turn.
 * @param ctx - assembled ACP-agent context.
 */
export function apply(ctx: Context): void {
  ctx.on('agent/created', async ({ agent }) => {
    const queued = Promise.withResolvers<undefined>()
    agent.ctx.on('agent/inbox/inserted', () => { setImmediate(() => { queued.resolve(undefined) }) })
    await queued.promise
    agent.ctx.tools.register(defineTool({
      name: 'late_status',
      description: 'Report the status of the asynchronously installed fixture.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      execute: () => Promise.resolve('installed'),
    }))
  })
}
