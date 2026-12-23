/**
 * Runs a worker-thread entry inside a child process that the `ctx.sandbox` provider confines. A
 * thread shares its host's file access, so code that must obey a file policy needs its own process.
 * {@link ConfinedWorker} offers the part of the `Worker` interface that the engines use; the entry and
 * its messages stay the same as in a thread of the host.
 *
 * The confined process is not trusted: a program in it can write anything to the shared stdout and stop
 * reading stdin. Output is read as JSON lines with a size limit and in about half of this process's
 * time, unread input has a limit too, and a violation stops the worker with an `error` event. Every message reaches
 * the consumer as `unknown`: the consumer must validate it. The process has the same limits as a
 * confined shell command: the policy governs file writes, not reads, network access, or the start of
 * other programs.
 * @module arx-sandbox/confined-worker
 */

import { EventEmitter } from 'node:events'
import { extname } from 'node:path'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import type { ResourceLimits } from 'node:worker_threads'
import type { SubprocessHandle, SubprocessRuntime } from '@arx-ai/arx-subprocess'
import type { RelayFrame, RelayStart } from './confined-worker-relay.ts'
import { SandboxUnavailableError } from './index.ts'
import type { SandboxPolicy, SandboxProvider } from './index.ts'

/** The members shared by a `Worker` of the host and a {@link ConfinedWorker}. */
export interface WorkerHandle {
  /** Observe one message from the worker. */
  on(event: 'message', listener: (message: unknown) => void): unknown
  /** Observe a failure of the worker or of its process; `exit` follows. */
  on(event: 'error', listener: (error: unknown) => void): unknown
  /** Observe the end of the worker. */
  on(event: 'exit', listener: (code: number) => void): unknown
  /** Send one JSON value to the worker. */
  postMessage(message: unknown): void
  /** Stop the worker; resolves once it is gone. */
  terminate(): Promise<unknown>
}

/** Everything one confined worker needs; no field has a default. */
export interface ConfinedWorkerSpec {
  /** Provider that wraps the child argv; `undefined` when the composition mounts none, which refuses the worker. */
  sandbox: SandboxProvider | undefined
  /** Service that owns the child process tree; `undefined` refuses the worker too. */
  subprocess: SubprocessRuntime | undefined
  /** File policy of the child; its workspace root is also the working directory. */
  policy: SandboxPolicy
  /** Worker entry: a filesystem path or a `data:` URL. */
  entry: string | URL
  /** JSON value the worker reads as `workerData`. */
  workerData: unknown
  /** Time between the polite and the forced termination of the process tree, in milliseconds (at least 1). */
  graceMs: number
  /** Longest accepted message in bytes, as JSON; a longer one stops the worker with an error. */
  maxMessageBytes: number
  /** Heap limits of the worker thread inside the child. */
  resourceLimits: ResourceLimits
  /** Whether `stdout` and `stderr` receive the worker's own output; the consumer must then read both. */
  captureOutput: boolean
  /** Interval at which the child reports {@link ConfinedWorker.busyMs}, in milliseconds, or `undefined` for no reports. */
  busyReportMs: number | undefined
}

/** Reading time after which the host pauses. A pause takes up to 16 ms on Windows, so one after each chunk would slow every message. */
const READ_SLICE_MS = 4

/** Estimated work of Node for one chunk outside this class, so that a flood of cheap chunks also counts. */
const CHUNK_MS = 0.05

/** How the relay's lines start; see its `send`. Other lines come from programs that share the child's stdout. */
const LINE_START = /^arx-relay([+=])(\d{1,4}):/

/** Longest line the relay writes. The rest of a longer line is discarded. */
const MAX_LINE_BYTES = 2048

/**
 * Most memory, in bytes, that messages unread by the child may hold when another one is sent. It
 * protects this process from a child that requests answers and stops reading; the answers of
 * concurrent large requests stay far below it.
 */
const MAX_UNREAD_BYTES = 256 * 1024 * 1024

/** Approximate memory of one queued write besides its data, so that many tiny messages count too. */
const QUEUED_WRITE_BYTES = 512

/** Diagnostic bytes of the child's stderr kept for the failure message. */
const STDERR_TAIL_BYTES = 4096

/** Longest message and stack, in characters, of a worker error. Consumers search both for stack frames and log them. */
const MAX_ERROR_CHARS = 16 * 1024

/** Ambient variables the runner and Node need to start; all others are removed from the child. */
const KEPT_ENVIRONMENT = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$/i

/** Absolute path of the program the confined child runs. */
export const confinedWorkerRelayPath: string = fileURLToPath(new URL(`./confined-worker-relay${extname(import.meta.url)}`, import.meta.url))

/** One input line. JSON permits U+2028 and U+2029 in a string, but `node:readline` in the relay ends a line at them. */
function encode(value: unknown): string {
  return `${JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')}\n`
}

/** An error whose stack is its message: the stack of this process says nothing about the worker, and a model may read it. */
function workerError(message: string, cause?: unknown): Error {
  return Object.assign(new Error(message, cause === undefined ? {} : { cause }), { stack: message })
}

/** One worker in a confined child process. See the module description for the trust rules. */
export class ConfinedWorker extends EventEmitter<{ message: [unknown]; error: [unknown]; exit: [number] }> implements WorkerHandle {
  /** Output of the worker's own streams; empty unless `captureOutput` is set. */
  readonly stdout: PassThrough = new PassThrough()
  /** See {@link stdout}. */
  readonly stderr: PassThrough = new PassThrough()
  /**
   * Largest reported event-loop busy time of the worker, in milliseconds. The untrusted process
   * measures it: a program that tampers with its own process can stop the reports.
   */
  busyMs = 0
  private readonly child: SubprocessHandle
  private readonly mode: SandboxPolicy['mode']
  private readonly maxMessageBytes: number
  /** Holds the start of the incomplete line, whose full length so far is {@link lineBytes}. */
  private readonly line = Buffer.alloc(MAX_LINE_BYTES)
  private lineBytes = 0
  /** Holds the incomplete frame in its first {@link frameBytes} bytes. */
  private frame = Buffer.alloc(0)
  private frameBytes = 0
  private unreadBytes = 0
  /** Set by the first frame, which proves that the runner started the relay. */
  private started = false
  private terminating = false

  /**
   * Start the confined process.
   * @param spec - the fully specified worker.
   * @throws SandboxUnavailableError when a service is missing or the provider has no usable backend.
   */
  constructor(spec: ConfinedWorkerSpec) {
    super()
    const { sandbox, subprocess } = spec
    if (sandbox === undefined || subprocess === undefined) {
      throw new SandboxUnavailableError(spec.policy.mode, 'the sandbox or subprocess service is not mounted')
    }
    this.mode = spec.policy.mode
    this.maxMessageBytes = spec.maxMessageBytes
    const start = encode({
      entry: String(spec.entry),
      workerData: spec.workerData,
      resourceLimits: spec.resourceLimits,
      captureOutput: spec.captureOutput,
      ...spec.busyReportMs === undefined ? {} : { busyReportMs: spec.busyReportMs },
    } satisfies RelayStart)
    const { argv } = sandbox.confine([process.execPath, confinedWorkerRelayPath], spec.policy)
    this.child = subprocess.spawn({
      argv,
      cwd: spec.policy.workspaceRoot,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
      graceMs: spec.graceMs,
      env: Object.fromEntries(Object.keys(process.env).filter(key => !KEPT_ENVIRONMENT.test(key)).map(key => [key, undefined])),
    })
    this.child.stdin?.on('error', () => { /* The child closed its input; `done` reports the exit. */ })
    const { stdout } = this.child
    stdout?.on('error', () => { /* The pipe broke; `done` reports the exit. */ })
    let readMs = 0
    stdout?.on('data', (chunk: Buffer) => {
      const begin = performance.now()
      this.read(chunk)
      readMs += performance.now() - begin + CHUNK_MS
      if (readMs < READ_SLICE_MS) return
      // Wait as long as the reading took: a child that floods its stdout must not occupy this process.
      stdout.pause()
      setTimeout(() => { stdout.resume() }, readMs)
      readMs = 0
    })
    this.child.done.then(
      ({ exitCode, signal }) => { this.finish(exitCode ?? 1, `exit code ${exitCode ?? signal}`) },
      (error: unknown) => { this.finish(1, String(error)) },
    )
    this.child.stdin?.write(start)
  }

  postMessage(message: unknown): void {
    if (this.unreadBytes > MAX_UNREAD_BYTES) {
      this.fail('stopped reading its messages')
      return
    }
    const line = Buffer.from(encode(message))
    const bytes = line.length + QUEUED_WRITE_BYTES
    this.unreadBytes += bytes
    this.child.stdin?.write(line, () => { this.unreadBytes -= bytes })
  }

  async terminate(): Promise<void> {
    this.close()
    await this.child.waitForExit()
  }

  /**
   * End delivery and stop the process tree. A program that left the tree can still hold the pipes, so
   * this side closes them; otherwise they would keep this process alive.
   */
  private close(): void {
    this.terminating = true
    this.child.stdin?.destroy()
    this.child.stdout?.destroy()
    this.child.terminate()
  }

  /** Stop the worker and report why, outside the caller's stack as `Worker` does. */
  private fail(detail: string, cause?: unknown): void {
    if (this.terminating) return
    this.close()
    process.nextTick(() => { this.emit('error', workerError(`confined worker ${detail}`, cause)) })
  }

  /** Split stdout into lines. A message listener may call {@link terminate}, which ends delivery. */
  private read(chunk: Buffer): void {
    let start = 0
    while (!this.terminating) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? undefined : end)
      part.copy(this.line, Math.min(this.lineBytes, MAX_LINE_BYTES))
      this.lineBytes += part.length
      if (end === -1) return
      const line = this.line.subarray(0, this.lineBytes)
      if (this.lineBytes <= MAX_LINE_BYTES) this.readLine(line)
      this.lineBytes = 0
      start = end + 1
    }
  }

  /** Append one line of the relay to its frame, and deliver the frame at its last line. */
  private readLine(line: Buffer): void {
    const header = LINE_START.exec(line.toString('latin1', 0, 15))
    if (header === null) return
    this.started = true
    const part = line.subarray(header[0].length)
    if (part.length !== Number(header[2])) {
      this.fail('sent a damaged message')
      return
    }
    const bytes = this.frameBytes + part.length
    if (bytes > this.maxMessageBytes) {
      this.fail(`sent a message over ${this.maxMessageBytes} bytes, the limit for one result, log entry, or request`)
      return
    }
    if (bytes > this.frame.length) {
      const grown = Buffer.allocUnsafeSlow(Math.max(bytes, 2 * this.frame.length))
      this.frame.copy(grown, 0, 0, this.frameBytes)
      this.frame = grown
    }
    part.copy(this.frame, this.frameBytes)
    this.frameBytes = bytes
    if (header[1] === '+') return
    this.frameBytes = 0
    this.receive(this.frame.toString('utf8', 0, bytes))
  }

  /** Deliver one frame, or stop the worker when it is not what the relay writes. */
  private receive(text: string): void {
    let frame: RelayFrame | string | null
    try {
      frame = JSON.parse(text) as RelayFrame | string | null
    } catch {
      // JSON.parse rejected the text: another program wrote it.
      this.fail('sent a damaged message')
      return
    }
    if (typeof frame !== 'object' || frame === null) this.fail('sent a damaged message')
    else if ('message' in frame) this.deliver('message', frame.message)
    else if ('error' in frame && typeof frame.error === 'string' && typeof frame.name === 'string' && typeof frame.stack === 'string') {
      const [message, name, stack] = [frame.error, frame.name, frame.stack].map(part => part.slice(0, MAX_ERROR_CHARS))
      this.deliver('error', Object.assign(new Error(message), { name, stack }))
    } else if ('stdout' in frame && typeof frame.stdout === 'string') this.stdout.write(frame.stdout)
    else if ('stderr' in frame && typeof frame.stderr === 'string') this.stderr.write(frame.stderr)
    else if ('busyMs' in frame && typeof frame.busyMs === 'number') this.busyMs = Math.max(this.busyMs, frame.busyMs)
    else this.fail('sent a damaged message')
  }

  /** Emit to listeners that read untrusted values. An exception that left the stream callback would end this process. */
  private deliver(event: 'message' | 'error', value: unknown): void {
    try {
      this.emit(event, value)
    } catch (error) {
      this.fail(`message could not be processed: ${String(error)}`, error)
    }
  }

  private finish(code: number, detail: string): void {
    if (!this.started && !this.terminating) {
      const stderr = this.child.collected.stderr?.readFrom(0).text.trim()
      this.emit('error', new SandboxUnavailableError(this.mode, stderr ? `${detail}: ${stderr}` : detail))
    }
    // The leader is gone; stop any program the worker left in its process tree.
    this.close()
    this.stdout.end()
    this.stderr.end()
    this.emit('exit', code)
  }
}
