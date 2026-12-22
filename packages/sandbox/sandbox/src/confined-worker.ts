/**
 * Runs a worker-thread entry inside a child process that the `ctx.sandbox` provider confines. A
 * thread shares its host's file access, so code that must obey a file policy needs its own process.
 * {@link ConfinedWorker} offers the part of the `Worker` interface that the engines use; the entry and
 * its messages stay the same as in a thread of the host.
 *
 * The confined process is not trusted. Its output is read as bounded JSON lines, and every message
 * reaches the consumer as `unknown`: the consumer must validate it. The process has the same limits as
 * a confined shell command: the policy governs file writes, not reads, network access, or the start of
 * other programs.
 * @module arx-sandbox/confined-worker
 */

import { EventEmitter } from 'node:events'
import { extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SubprocessHandle, SubprocessRuntime } from '@arx-ai/arx-subprocess'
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
  /** Longest accepted output line in bytes; a longer one stops the worker with an error. */
  maxMessageBytes: number
}

/** Diagnostic bytes of the child's stderr kept for the failure message. */
const STDERR_TAIL_BYTES = 4096

/** Ambient variables the runner and Node need to start; all others are removed from the child. */
const KEPT_ENVIRONMENT = /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR)$/i

/** Absolute path of the program the confined child runs. */
export const confinedWorkerRelayPath: string = fileURLToPath(new URL(`./confined-worker-relay${extname(import.meta.url)}`, import.meta.url))

/** One worker in a confined child process. See the module description for the trust rules. */
export class ConfinedWorker extends EventEmitter<{ message: [unknown]; error: [unknown]; exit: [number] }> implements WorkerHandle {
  private readonly child: SubprocessHandle
  private readonly mode: SandboxPolicy['mode']
  private readonly maxMessageBytes: number
  private partial: Buffer[] = []
  private partialBytes = 0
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
    const { argv } = spec.sandbox.confine([process.execPath, confinedWorkerRelayPath], spec.policy)
    this.child = spec.subprocess.spawn({
      argv,
      cwd: spec.policy.workspaceRoot,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: STDERR_TAIL_BYTES } },
      graceMs: spec.graceMs,
      env: Object.fromEntries(Object.keys(process.env).filter(key => !KEPT_ENVIRONMENT.test(key)).map(key => [key, undefined])),
    })
    this.child.stdin?.on('error', () => { /* The child closed its input; `done` reports the exit. */ })
    this.child.stdout?.on('data', (chunk: Buffer) => { this.read(chunk) })
    this.child.done.then(
      ({ exitCode, signal }) => { this.finish(exitCode ?? 1, `exit code ${exitCode ?? signal}`) },
      (error: unknown) => { this.finish(1, String(error)) },
    )
    this.postMessage({ entry: String(spec.entry), workerData: spec.workerData })
  }

  postMessage(message: unknown): void {
    // JSON permits these separators inside a string, but `node:readline` in the relay ends a line at them.
    const line = JSON.stringify(message).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029')
    this.child.stdin?.write(`${line}\n`)
  }

  async terminate(): Promise<void> {
    this.terminating = true
    this.child.terminate()
    await this.child.waitForExit()
  }

  /** Split stdout into lines. A message listener may call {@link terminate}, which ends delivery. */
  private read(chunk: Buffer): void {
    let start = 0
    while (!this.terminating) {
      const end = chunk.indexOf(10, start)
      const part = chunk.subarray(start, end === -1 ? undefined : end)
      this.partialBytes += part.length
      if (this.partialBytes > this.maxMessageBytes) {
        void this.terminate()
        this.emit('error', new Error(`confined worker sent a message over ${this.maxMessageBytes} bytes`))
        return
      }
      this.partial.push(part)
      if (end === -1) return
      const line = Buffer.concat(this.partial).toString()
      this.partial = []
      this.partialBytes = 0
      start = end + 1
      this.receive(line)
    }
  }

  /** Deliver one frame. Other lines come from programs that share the child's stdout and are dropped. */
  private receive(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      // JSON.parse rejected the line, so it is not a frame.
      return
    }
    if (typeof frame !== 'object' || frame === null) return
    if ('message' in frame) {
      this.started = true
      this.emit('message', frame.message)
    } else if ('error' in frame) {
      this.started = true
      // The text already holds the worker's stack; the stack of this process would mislead.
      const text = String(frame.error)
      this.emit('error', Object.assign(new Error(text), { stack: text }))
    }
  }

  private finish(code: number, detail: string): void {
    if (!this.started && !this.terminating) {
      const stderr = this.child.collected.stderr?.readFrom(0).text.trim()
      this.emit('error', new SandboxUnavailableError(this.mode, stderr ? `${detail}: ${stderr}` : detail))
    }
    // The leader is gone; stop any program the worker left in its process tree.
    this.child.terminate()
    this.emit('exit', code)
  }
}
