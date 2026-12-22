/**
 * Test helper that runs a full garbage collection without a process flag.
 * @module arx-isolated-project-runtime/tests/collect-garbage
 */
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

setFlagsFromString('--expose-gc')
/** Collects every unreachable object before it returns. */
export const collectGarbage = runInNewContext('gc') as () => void
