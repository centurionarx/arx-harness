#!/usr/bin/env node
/**
 * Closed-runtime JSON-RPC agent bin. Bare plugins resolve from the installed
 * runtime closure while relative plugins remain configuration-relative.
 *
 * The Python SDK's executable always starts this entry, whatever script its
 * command line names, so this entry also serves `ConfinedWorker`: that class
 * starts `process.execPath` with the relay's path as the first argument.
 *
 * @module @arx-ai/arx-sdk-jsonrpc-demo/packaged-bin
 */

import { confinedWorkerRelayPath } from '@arx-ai/arx-sandbox'

import { runJsonrpcAgent } from './runner.ts'

/* v8 ignore start -- exercised through the built Python runtime carriers */
if (process.argv[2] === confinedWorkerRelayPath) {
  await import('@arx-ai/arx-sandbox/confined-worker-relay')
} else {
  await runJsonrpcAgent(import.meta.url)
}
/* v8 ignore stop */
