#!/usr/bin/env node
/**
 * Process entry of the isolated project worker. The service manager passes the listening socket as file
 * descriptor 3, sets the working directory to the workspace volume and sets `ARX_HOME` to this worker's own state.
 * @module @arx-ai/arx-web-auth/bin
 */
import { createServer } from 'node:http'
import { installFailLoud } from '@arx-ai/arx-app-boot'
import { serveWorker, WORKER_NAME } from './index.ts'

/** First file descriptor that systemd passes to a socket-activated service. */
const LISTEN_FD = 3

const server = createServer()
const worker = serveWorker(server, (error) => {
  process.stderr.write(`${WORKER_NAME}: assignment failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
  process.exit(1)
})
installFailLoud(WORKER_NAME, process, () => worker.close())
process.once('SIGTERM', () => {
  worker.close().then(() => process.exit(0), (error: unknown) => {
    process.stderr.write(`${WORKER_NAME}: stop failed: ${String(error)}\n`)
    process.exit(1)
  })
})
server.listen({ fd: LISTEN_FD })
