/**
 * Test helper that runs a full garbage collection without a process flag.
 * @module arx-isolated-project-runtime/tests/collect-garbage
 */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

setFlagsFromString('--expose-gc')
/** Collects every unreachable object before it returns. */
export const collectGarbage = runInNewContext('gc') as () => void

/**
 * Collects repeatedly while an operation waits, so that a collection also follows the arrival of its response headers.
 * @param operation - The pending operation.
 * @returns The operation's own result.
 */
export async function whileCollectingGarbage<T>(operation: Promise<T>): Promise<T> {
  const timer = setInterval(collectGarbage, 50)
  try { return await operation } finally { clearInterval(timer) }
}
