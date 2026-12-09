/**
 * Bounded durability barrier the runtime awaits before it releases a
 * session-backed child. Releasing a child removes its session from the live
 * store, while session persistence writes the session's buffered events only
 * when it later observes the disposal; a listing between the two sees the
 * child in neither source. Flushing first makes the persisted header exist
 * before the live record disappears. The wait is bounded because release is a
 * teardown step: a stalled persistence backend must not hold the child, or the
 * parent tearing it down, indefinitely.
 *
 * @module @arx-ai/arx-subagent
 */

import type { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import { errorChain } from '@arx-ai/arx-llm'

/**
 * Await the child's `session/flush` durability checkpoint for at most
 * `timeoutMs`, then return. A child whose session already left the live store
 * (a repeated release) needs no flush. A failed or late flush is logged as a
 * warning and never rejects: the caller always proceeds to release, and the
 * persistence coordinator still drains the session when it observes the
 * disposal.
 * @param ctx - the runtime context that supplies the session store and logger.
 * @param child - the session-backed child about to be released.
 * @param timeoutMs - the longest wait for the flush, in milliseconds.
 * @returns after the flush settles or the bound expires, whichever is first.
 */
export async function flushBeforeRelease(ctx: Context, child: Agent, timeoutMs: number): Promise<void> {
  const sessions = ctx.get('sessions')
  if (sessions?.get(child.session.id) !== child.session) return
  const flushed = sessions.flush(child.session).then(
    () => 'flushed' as const,
    (error: unknown) => {
      ctx.logger.warn(
        `subagent "${child.id}" session flush before release failed; the child may be missing `
        + `from listings until persistence drains it, and its persisted state may be stale: ${errorChain(error)}`,
      )
      return 'failed' as const
    },
  )
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => { resolve('expired') }, timeoutMs)
  })
  try {
    if (await Promise.race([flushed, expired]) === 'expired') {
      ctx.logger.warn(
        `subagent "${child.id}" session flush before release did not settle within ${timeoutMs} ms; `
        + 'releasing the child without it',
      )
    }
  } finally {
    clearTimeout(timer)
  }
}
