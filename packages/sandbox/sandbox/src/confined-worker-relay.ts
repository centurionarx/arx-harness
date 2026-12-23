/**
 * Program that the confined child process of `ConfinedWorker` runs. Its main thread owns
 * the protocol: it reads JSON lines from stdin, runs the requested entry in a worker thread, and
 * writes JSON lines to stdout. The first input line is the {@link RelayStart} value; every later line
 * is one message for the worker. The process exits when the worker exits or stdin ends, so it cannot
 * outlive its host. Node runs this file directly from source, so it holds only erasable TypeScript
 * and imports only Node modules.
 * @module @arx-ai/arx-sandbox/confined-worker-relay
 */

import { write } from 'node:fs'
import { createInterface } from 'node:readline'
import { inspect } from 'node:util'
import { Worker } from 'node:worker_threads'
import type { ResourceLimits } from 'node:worker_threads'

/** The first line the host sends. */
export interface RelayStart {
  /** Worker entry: a filesystem path or a `data:` URL. */
  entry: string
  /** JSON value the worker reads as `workerData`. */
  workerData: unknown
  /** Heap limits of the worker thread. */
  resourceLimits: ResourceLimits
  /** Whether the worker's own stdout and stderr return as frames; otherwise both join this process's stderr. */
  captureOutput: boolean
  /** Interval between reports of the worker's event-loop busy time, in milliseconds; absent for none. */
  busyReportMs?: number
}

/** One value the relay sends. */
export type RelayFrame =
  | { message: unknown }
  | { error: string; name: string; stack: string }
  | { stdout: string }
  | { stderr: string }
  | { busyMs: number }

/**
 * Largest write, in bytes. Programs that the worker starts can share this stdout. The system writes at
 * most 2048 bytes (the low-water mark of a macOS socket) without interleaving them with their output,
 * so a long frame needs several lines, one write carries only whole lines, and each write waits for
 * the previous one: queued writes would be merged into a larger one.
 */
const WRITE_BYTES = 2048

/** Bytes of a frame that one line carries; the rest of a write is for the line's header and newlines. */
const PART_BYTES = 2000

/** Unwritten bytes above which the next frame ends the worker. They are outside the heap, so no heap limit applies. */
const MAX_QUEUED_BYTES = 256 * 1024 * 1024

/** Approximate memory of one queued line besides its bytes, so that many short lines count too. */
const QUEUED_LINE_BYTES = 256

const STDOUT = 1

/** Lines in order. Those before {@link nextLine} are written: removing each one from a long array takes quadratic time. */
let lines: Buffer[] = []
let nextLine = 0
let queuedBytes = 0
let writing = false
/** Set when the worker exceeded {@link MAX_QUEUED_BYTES}; its later frames are dropped. */
let stopped = false

/**
 * Write to stdout outside this thread. `process.stdout` blocks the thread on Windows while the host does
 * not read; the worker's messages would then wait in its port, where {@link MAX_QUEUED_BYTES} misses them.
 */
function writeOut(bytes: Buffer): void {
  write(STDOUT, bytes, (error, written) => {
    // Node makes a stdout pipe non-blocking on Linux and macOS, so a full pipe reports EAGAIN there.
    if (error?.code === 'EAGAIN') setTimeout(writeOut, 1, bytes)
    else if (error !== null) process.exit(1)
    else if (written < bytes.length) writeOut(bytes.subarray(written))
    else writeNext()
  })
}

function writeNext(): void {
  const first = nextLine
  let bytes = 0
  for (let line = lines[nextLine]; line !== undefined && bytes + line.length <= WRITE_BYTES; line = lines[++nextLine]) bytes += line.length
  writing = nextLine > first
  if (writing) {
    queuedBytes -= bytes + (nextLine - first) * QUEUED_LINE_BYTES
    writeOut(Buffer.concat(lines.slice(first, nextLine)))
  } else if (exitCode !== undefined) process.exit(exitCode)
  if (nextLine > lines.length / 2) {
    lines = lines.slice(nextLine)
    nextLine = 0
  }
}

/**
 * Queue one frame as lines `arx-relay<mark><byte count>:<bytes>`, where the mark is `+` when more
 * lines of the frame follow and `=` on its last one. The leading newline ends any partial line that
 * another program left.
 */
function send(frame: RelayFrame): void {
  const bytes = Buffer.from(JSON.stringify(frame))
  for (let start = 0; start < bytes.length; start += PART_BYTES) {
    const part = bytes.subarray(start, start + PART_BYTES)
    const mark = start + PART_BYTES < bytes.length ? '+' : '='
    const line = Buffer.concat([Buffer.from(`\narx-relay${mark}${part.length}:`), part, Buffer.from('\n')])
    lines.push(line)
    queuedBytes += line.length + QUEUED_LINE_BYTES
  }
  if (!writing) writeNext()
}

/** Send a frame of the worker, or end a worker that sends faster than the host reads. */
function forward(worker: Worker, frame: RelayFrame): void {
  if (stopped) return
  if (queuedBytes <= MAX_QUEUED_BYTES) {
    send(frame)
    return
  }
  stopped = true
  // The host may hold the first lines of the current frame: keep the rest of it, up to its `=` line. A
  // frame's own bytes are JSON, which has no newline.
  const last = lines.findIndex((line, index) => index >= nextLine && line.includes('\narx-relay='))
  lines = lines.slice(nextLine, last + 1)
  nextLine = 0
  const message = 'the worker sends messages faster than they are read'
  send({ error: message, name: 'Error', stack: message })
  void worker.terminate()
}

/** Set when the worker ended: this process exits once every frame is written. */
let exitCode: number | undefined

function start({ entry, workerData, resourceLimits, captureOutput, busyReportMs }: RelayStart): Worker {
  const worker = new Worker(entry.startsWith('data:') ? new URL(entry) : entry, {
    workerData,
    env: {},
    execArgv: [],
    resourceLimits,
    stdout: true,
    stderr: captureOutput,
  })
  if (captureOutput) {
    worker.stdout.setEncoding('utf8').on('data', (stdout: string) => { forward(worker, { stdout }) })
    worker.stderr.setEncoding('utf8').on('data', (stderr: string) => { forward(worker, { stderr }) })
  } else {
    worker.stdout.pipe(process.stderr)
  }
  if (busyReportMs !== undefined) {
    setInterval(() => { forward(worker, { busyMs: worker.performance.eventLoopUtilization().active }) }, busyReportMs)
  }
  worker.on('message', (message: unknown) => { forward(worker, { message }) })
  worker.on('error', (thrown: unknown) => {
    // The program chooses these values, so none of them has to be text.
    const { message, name, stack }: Record<'message' | 'name' | 'stack', unknown> = thrown instanceof Error
      ? { message: thrown.message, name: thrown.name, stack: thrown.stack }
      : { message: thrown, name: 'Error', stack: undefined }
    const error = typeof message === 'string' ? message : inspect(message)
    forward(worker, { error, name: typeof name === 'string' ? name : 'Error', stack: typeof stack === 'string' ? stack : error })
  })
  worker.on('exit', (code) => {
    exitCode = code
    if (!writing) writeNext()
  })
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
