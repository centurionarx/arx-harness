import type { Context } from '@arx-ai/cordis'
import type { PersistenceBackend } from '@arx-ai/arx-session-persistence'

export const name = 'refused-session-storage'
export const inject = ['sessionPersistence', 'sessions']

/**
 * Refuse every session storage read until the first turn ends, as a storage
 * outage at session start does. The session's persistence initialization is
 * refused, so its first turn fails; later turns find storage usable again.
 */
export function apply(ctx: Context): void {
  const storage = ctx.sessionPersistence as unknown as Pick<PersistenceBackend, 'loadStored'>
  const loadStored = storage.loadStored
  let refused = true
  storage.loadStored = async (id, signal) => {
    if (refused) throw new Error('snapshot session storage refused')
    return loadStored.call(storage, id, signal)
  }
  ctx.effect(() => () => { storage.loadStored = loadStored }, 'restore session storage')
  ctx.on('session/event', (_session, event) => {
    if (event.type === 'turn/end') refused = false
  })
}
