/**
 * Test support for suites that boot a profile in process through
 * `runProfile`, which registers anonymous signal and fail-loud handlers on
 * `process` and hands back no way to remove them.
 * @module
 */

import { createLaunchEnvironmentSnapshot } from '@arx-ai/arx-launch-environment'
import type { Context } from '@arx-ai/cordis'
import { runProfile } from '../src/profile-boot.ts'

/** The process events `runProfile` adds listeners to. */
const PROFILE_PROCESS_EVENTS = ['SIGTERM', 'SIGINT', 'unhandledRejection'] as const

/**
 * Boot `profile` from the current `$ARX_HOME` and return a disposer that
 * disposes the tree and removes exactly the process listeners this boot added.
 * @param profile - the profile name.
 * @param patchFiles - `--patch` overlay paths.
 * @returns the booted root context and its disposer.
 */
export async function bootProfile(
  profile: string,
  patchFiles: readonly string[] = [],
): Promise<{ ctx: Context; dispose: () => Promise<void> }> {
  // The generic emitter view: the `Process` overloads take one event literal at a time.
  const emitter: NodeJS.EventEmitter = process
  const before = new Map(PROFILE_PROCESS_EVENTS.map(event => [event, new Set(emitter.listeners(event))]))
  const release = (): void => {
    for (const event of PROFILE_PROCESS_EVENTS) {
      for (const listener of emitter.listeners(event)) {
        if (!before.get(event)?.has(listener)) emitter.off(event, listener as (...args: unknown[]) => void)
      }
    }
  }
  try {
    const { ctx } = await runProfile({
      environment: createLaunchEnvironmentSnapshot([]),
      profile,
      patchFiles,
      args: [],
      version: '0.0.0-test',
    })
    return {
      ctx,
      dispose: async () => {
        try {
          await ctx.fiber.dispose()
        } finally {
          release()
        }
      },
    }
  } catch (error) {
    release()
    throw error
  }
}
