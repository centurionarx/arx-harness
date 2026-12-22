import type { Context } from '@arx-ai/cordis'
import * as toolTodo from '@arx-ai/arx-tool-todo'

export const name = 'slow-tool-todo'
export { Config, inject } from '@arx-ai/arx-tool-todo'

/** Snapshot-only stand-in for a plugin that awaits an external service before it registers its tool. */
export async function apply(ctx: Context, config: toolTodo.Config): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 1_000))
  await ctx.plugin(toolTodo, config)
}
