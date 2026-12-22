/**
 * Runs a worker-thread entry inside a child process that the `ctx.sandbox` provider confines. A
 * thread shares its host's file access, so code that must obey a file policy needs its own process.
 * {@link ConfinedWorker} offers the part of the `Worker` interface that the engines use; the entry and
 * its messages stay the same as in a thread of the host.
 *
 * The confined process is not trusted: a program in it can write anything to the shared stdout and stop
 * reading stdin. Output is read as JSON lines with a size limit, one chunk per event-loop turn, unread
 * input has a limit too, and a violation stops the worker with an `error` event. Every message reaches
 * the consumer as `unknown`: the consumer must validate it. The process has the same limits as a
 * confined shell command: the policy governs file writes, not reads, network access, or the start of
 * other programs.
 * @module arx-sandbox/confined-worker
 */

import { EventEmitter } from 'node:events'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessHandle, SubprocessRuntime } from '@arx-ai/arx-subprocess'
import type { RelayFrame } from './confined-worker-relay.ts'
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
  /** Provider that wraps the child argv. */
  sandbox: SandboxProvider
  /** Service that owns the child process tree. */
  subprocess: SubprocessRuntime
  /** File policy of the child; its workspace root is also the working directory. */
  policy: SandboxPolicy
  /** Worker entry: a filesystem path or a `data:` URL. */
  entry: string | URL
  /** JSON value the worker reads as `workerData`. */
  workerData: unknown
  /** Time between the polite and the forced termination of the process tree, in milliseconds (at least 1). */
  graceMs: number
  /**
   * Longest accepted output line, and most input the child may leave unread before the next message,
   * in bytes; more stops the worker with an error.
   */
  maxMessageBytes: number
}

/** How the relay's lines start. Other lines come from programs that share the child's stdout. */
const FRAME_START = /^\{"(?:message|error)":/

/** Diagnostic bytes of the child's stderr kept for the failure message. */
const STDERR_TAIL_BYTES = 4096

/** Ambient variables the runner and Node need to start; all others are removed from the child. */
const KEPT_ENVIRONMENT = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$/i

/** Absolute path of the program the confined child runs. */
export const confinedWorkerRelayPath: string = fileURLToPath(new URL(`./confined-worker-relay${extname(import.meta.url)}`, import.meta.url))

/** One input line. JSON permits U+2028 and U+2029 in a string, but `node:readline` in the relay ends a line at them. */
function encode(value: unknown): string {
  return `${JSON.stringify(value).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')}\n`
}

/** One worker in a confined child process. See the module description for the trust rules. */
export class ConfinedWorker extends EventEmitter<{ message: [unknown]; error: [unknown]; exit: [number] }> implements WorkerHandle {
  private readonly child: SubprocessHandle
  private readonly mode: SandboxPolicy['mode']
  private readonly maxMessageBytes: number
  /** Holds the incomplete line in its first {@link lineBytes} bytes; one buffer, so tiny writes cost no more than their bytes. */
  private line = Buffer.alloc(0)
  private lineBytes = 0
  /** Set by the first frame, which proves that the runner started the relay. */
  private started = false
  private terminating = false

  /**
   * Start the confined process.
   * @param spec - the fully specified worker.
   * @throws SandboxUnavailableError when the provider has no usable backend.
   */
  constructor(spec: ConfinedWorkerSpec) {
    super()
    this.mode = spec.policy.mode
    this.maxMessageBytes = spec.maxMessageBytes
    const start = encode({ entry: String(spec.entry), workerData: spec.workerData })
    const { argv } = spec.sandbox.confine([process.execPath, confinedWorkerRelayPath], spec.policy)
    this.child = spec.subprocess.spawn({
      argv,
      cwd: spec.policy.workspaceRoot,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
      graceMs: spec.graceMs,
      env: Object.fromEntries(Object.keys(process.env).filter(key => !KEPT_ENVIRONMENT.test(key)).map(key => [key, undefined])),
    })
    this.child.stdin?.on('error', () => { /* The child closed its input; `done` reports the exit. */ })
    const { stdout } = this.child
    stdout?.on('error', () => { /* The pipe broke; `done` reports the exit. */ })
    stdout?.on('data', (chunk: Buffer) => {
      // One chunk per event-loop turn: a child that floods its stdout must not occupy this process.
      stdout.pause()
      setImmediate(() => { stdout.resume() })
      this.read(chunk)
    })
    this.child.done.then(
      ({ exitCode, signal }) => { this.finish(exitCode ?? 1, `exit code ${exitCode ?? signal}`) },
      (error: unknown) => { this.finish(1, String(error)) },
    )
    this.child.stdin?.write(start)
  }

  postMessage(message: unknown): void {
    const { stdin } = this.child
    if (stdin !== undefined && stdin.writableLength > this.maxMessageBytes) {
      this.fail(`left over ${this.maxMessageBytes} bytes unread`)
      return
    }
    stdin?.write(encode(message))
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
  private fail(detail: string): void {
    if (this.terminating) return
    this.close()
    process.nextTick(() => { this.emit('error', new Error(`confined worker ${detail}`)) })
  }

  /** Split stdout into lines. A message listener may call {@link terminate}, which ends delivery. */
  private read(chunk: Buffer): void {
    let start = 0
    while (!this.terminating) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? undefined : end)
      const bytes = this.lineBytes + part.length
      if (bytes > this.maxMessageBytes) {
        this.fail(`sent a message over ${this.maxMessageBytes} bytes`)
        return
      }
      if (bytes > this.line.length) {
        const grown = Buffer.allocUnsafeSlow(Math.max(bytes, 2 * this.line.length))
        this.line.copy(grown, 0, 0, this.lineBytes)
        this.line = grown
      }
      part.copy(this.line, this.lineBytes)
      this.lineBytes = bytes
      if (end === -1) return
      this.lineBytes = 0
      start = end + 1
      if (FRAME_START.test(this.line.toString('latin1', 0, Math.min(bytes, 12)))) this.receive(this.line.toString('utf8', 0, bytes))
    }
  }

  /** Deliver one frame, or stop the worker when its line is not what the relay writes. */
  private receive(line: string): void {
    this.started = true
    try {
      const frame = JSON.parse(line) as RelayFrame
      if ('message' in frame) {
        this.emit('message', frame.message)
        return
      }
      if (typeof frame.error === 'string') {
        // The text already holds the worker's stack; the stack of this process would mislead.
        this.emit('error', Object.assign(new Error(frame.error), { stack: frame.error }))
        return
      }
    } catch {
      // The line is not JSON, or a listener could not process the message. An exception that left
      // this stream callback would end the process.
    }
    this.fail('sent a damaged message')
  }

  private finish(code: number, detail: string): void {
    if (!this.started && !this.terminating) {
      const stderr = this.child.collected.stderr?.readFrom(0).text.trim()
      this.emit('error', new SandboxUnavailableError(this.mode, stderr ? `${detail}: ${stderr}` : detail))
    }
    // The leader is gone; stop any program the worker left in its process tree.
    this.close()
    this.emit('exit', code)
  }
}
