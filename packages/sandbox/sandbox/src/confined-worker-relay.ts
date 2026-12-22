/**
 * Program that the confined child process of {@link startConfinedWorker} runs. Its main thread owns
 * the protocol: it reads JSON lines from stdin, runs the requested entry in a worker thread, and
 * writes JSON lines to stdout. The first input line is the {@link RelayStart} value; every later line
 * is one message for the worker. The process exits when the worker exits or stdin ends, so it cannot
 * outlive its host. Node runs this file directly from source, so it holds only erasable TypeScript
 * and imports only Node modules.
 * @module @arx-ai/arx-sandbox/confined-worker-relay
 */

import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'

/** The first line the host sends. */
export interface RelayStart {
  /** Worker entry: a filesystem path or a `data:` URL. */
  entry: string
  /** JSON value the worker reads as `workerData`. */
  workerData: unknown
}

/** One line the relay sends; anything else on stdout is not part of the protocol. */
export type RelayFrame = { message: unknown } | { error: string }

/** Write one frame. The leading newline ends any partial line that a program sharing this stdout left. */
function send(frame: RelayFrame): void {
  process.stdout.write(`\n${JSON.stringify(frame)}\n`)
}

function start({ entry, workerData }: RelayStart): Worker {
  const worker = new Worker(entry.startsWith('data:') ? new URL(entry) : entry, {
    workerData,
    env: {},
    execArgv: [],
    stdout: true,
  })
  worker.stdout.pipe(process.stderr)
  worker.on('message', (message: unknown) => { send({ message }) })
  worker.on('error', (error: unknown) => { send({ error: error instanceof Error ? error.stack ?? error.message : String(error) }) })
  // Pipe writes can be asynchronous: exit only after the frames before this empty write are flushed.
  worker.on('exit', (code) => { process.stdout.write('', () => { process.exit(code) }) })
  return worker
}

let worker: Worker | undefined
createInterface({ input: process.stdin })
  .on('line', (line) => {
    const value: unknown = JSON.parse(line)
    if (worker === undefined) worker = start(value as RelayStart)
    else worker.postMessage(value)
  })
  .on('close', () => { process.exit(0) })
