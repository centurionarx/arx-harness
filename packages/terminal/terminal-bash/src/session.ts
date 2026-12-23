/** Persistent PTY session over the subprocess seam's terminal primitive. */

import { Buffer } from 'node:buffer'
import type {
  SubprocessOutcome,
  SubprocessTerminalForeground,
  SubprocessTerminalHandle,
} from '@arx-ai/arx-subprocess'
import { TerminalError } from '@arx-ai/arx-terminal'
import type {
  TerminalBackendSession,
  TerminalReadRequest,
  TerminalReadResult,
  TerminalSendOperation,
  TerminalSendRead,
  TerminalSendRequest,
  TerminalSendResult,
  TerminalSessionStatus,
  TerminalSignal,
  TerminalSignalResult,
  TerminalWaitReason,
} from '@arx-ai/arx-terminal'
import type { ResolvedConfig } from './config.ts'
import { CONTROLLED_PROMPT, CURSOR_POSITION_REPLY, TerminalSanitizer } from './sanitize.ts'

/**
 * The default terminal line discipline turns these input characters (Ctrl-C,
 * Ctrl-Z, Ctrl-\) into SIGINT, SIGTSTP, and SIGQUIT for the foreground group.
 */
const SIGNAL_CHARACTERS = /[\x03\x1a\x1c]/

/** A prompt bash owes after a foreground signal; see `LocalPtySession.signalPrompt`. */
interface SignalPrompt {
  readonly knownGroups: Set<number>
  targetPgid: number | undefined
}

/** Index of the first code point at or after `start` once at least `excessBytes` UTF-8 bytes from `start` are skipped. */
function skipUtf8(text: string, start: number, excessBytes: number): number {
  let index = start
  let excess = excessBytes
  while (excess > 0) {
    const code = text.codePointAt(index) as number
    excess -= code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    index += code < 0x10000 ? 1 : 2
  }
  return index
}

function utf8Tail(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const start = skipUtf8(text, 0, Buffer.byteLength(text) - maxBytes)
  return { text: text.slice(start), truncated: start > 0 }
}

function countNewlines(text: string): number {
  let count = 0
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count += 1
  return count
}

/**
 * Newest text within a byte limit and an optional line limit. Reads return
 * exactly the text within both limits. Between reads `append` lets the text
 * exceed a limit by up to a quarter before cutting it, so the cost of a cut,
 * which is proportional to the retained text, is spread over many appends.
 */
class BoundedTextBuffer {
  private value = ''
  private bytes = 0
  private newlines = 0
  private dropped = false

  constructor(
    private readonly maxBytes: number,
    private readonly maxLines = Infinity,
  ) {}

  append(text: string): void {
    this.value += text
    this.bytes += Buffer.byteLength(text)
    this.newlines += countNewlines(text)
    if (this.bytes > this.maxBytes * 1.25 || this.newlines >= this.maxLines * 1.25) this.trim()
  }

  consume(): TerminalSendRead {
    const { text: delta, truncated } = this.snapshot()
    this.value = ''
    this.bytes = 0
    this.newlines = 0
    this.dropped = false
    return { delta, truncated }
  }

  snapshot(): { text: string; truncated: boolean } {
    this.trim()
    return { text: this.value, truncated: this.dropped }
  }

  private trim(): void {
    let start = 0
    for (let excess = this.newlines + 1 - this.maxLines; excess > 0; excess -= 1) {
      start = this.value.indexOf('\n', start) + 1
    }
    start = skipUtf8(this.value, start, this.bytes - Buffer.byteLength(this.value.slice(0, start)) - this.maxBytes)
    if (start === 0) return
    const removed = this.value.slice(0, start)
    this.value = this.value.slice(start)
    this.bytes -= Buffer.byteLength(removed)
    this.newlines -= countNewlines(removed)
    this.dropped = true
  }
}

class LocalSendOperation implements TerminalSendOperation {
  private readonly output: BoundedTextBuffer
  private readonly promise: PromiseWithResolvers<TerminalSendResult>
  private finished = false
  private cancellationRequested = false
  private initialForegroundLeftWait: boolean
  private initialForegroundPgid: number | undefined

  constructor(
    maxBytes: number,
    readonly startedAt: number,
    private readonly onCancel: () => void,
  ) {
    this.output = new BoundedTextBuffer(maxBytes)
    this.promise = Promise.withResolvers<TerminalSendResult>()
    this.initialForegroundLeftWait = true
  }

  get done(): Promise<TerminalSendResult> {
    return this.promise.promise
  }

  get settled(): boolean {
    return this.finished
  }

  get cancelRequested(): boolean {
    return this.cancellationRequested
  }

  append(text: string): void {
    if (!this.finished) this.output.append(text)
  }

  settle(waitReason: TerminalWaitReason, sessionStatus: TerminalSessionStatus, inheritedTruncation: boolean): void {
    if (this.finished) return
    this.finished = true
    const read = this.output.snapshot()
    this.promise.resolve({
      viewport: read.text,
      waitReason,
      sessionStatus,
      truncated: read.truncated || inheritedTruncation,
    })
  }

  fail(error: unknown): void {
    if (this.finished) return
    this.finished = true
    this.promise.reject(error)
  }

  readOutput(): TerminalSendRead {
    return this.output.consume()
  }

  setInitialForeground(foreground: SubprocessTerminalForeground | undefined): void {
    this.initialForegroundPgid = foreground?.processGroupId
    this.initialForegroundLeftWait = foreground?.inputWaiting !== true
  }

  acceptsStdinWait(pgid: number, waiting: boolean): boolean {
    // The same group may still expose the wait that existed before terminal.write.
    // Observe every poll so a departure before the exact-settlement threshold
    // still makes a later return to that wait post-write evidence.
    if (pgid !== this.initialForegroundPgid) return waiting
    if (!waiting) this.initialForegroundLeftWait = true
    return waiting && this.initialForegroundLeftWait
  }

  cancel(): boolean {
    if (this.finished) return false
    this.cancellationRequested = true
    this.onCancel()
    return true
  }
}

/** Backend session wrapping one provider-owned terminal process. */
export class LocalPtySession implements TerminalBackendSession {
  motd = ''
  readonly pid: number
  private readonly decoder = new TextDecoder()
  private readonly sanitizer: TerminalSanitizer
  private readonly scrollback: BoundedTextBuffer
  private readonly outputEnded = Promise.withResolvers<void>()
  private readonly completion: Promise<void>
  private statusValue: TerminalSessionStatus = { kind: 'running' }
  // TODO(pty-send-state-consolidation): Fold the per-send fields below
  // (active/activeTimer/activeDeadlineTimer/activeAbort/interrupting/
  // activeWrite/pollingReady/polling) into one send-lifecycle owner; the
  // cancellation/readiness interplay now has enough pinned tests to carry
  // that refactor safely.
  private active: LocalSendOperation | undefined
  private activeTimer: NodeJS.Timeout | undefined
  private activeDeadlineTimer: NodeJS.Timeout | undefined
  private activeAbort: (() => void) | undefined
  private interrupting: LocalSendOperation | undefined
  private activeWrite: Promise<boolean> | undefined
  private pollingReady: LocalSendOperation | undefined
  private polling = false
  private promptSeen = false
  private promptMarkerCount = 0
  private promptTextSeen = false
  private promptTail = ''
  /** Process groups observed owning the foreground since the latest prompt marker. */
  private readonly foregroundGroups = new Set<number>()
  /**
   * Set when a bash-dialect foreground signal reaches a group other than the
   * shell's, through `signal`, send cancellation, or a typed Ctrl-C, Ctrl-Z, or
   * Ctrl-\, and cleared by the next prompt marker. Bash prints that prompt only
   * after `PROMPT_COMMAND` and the commands it starts have run. `knownGroups`
   * holds the groups observed in the foreground before the signal, including
   * the signalled group once the provider reports it.
   */
  private signalPrompt: SignalPrompt | undefined
  private shellPgid: number | undefined
  private initializing = false
  private lastOutputAt = Date.now()
  private closing = false
  private closePromise: Promise<void> | undefined
  private transportFailure: Error | undefined

  constructor(
    private readonly terminal: SubprocessTerminalHandle,
    private readonly config: ResolvedConfig,
  ) {
    this.pid = terminal.pid
    this.sanitizer = new TerminalSanitizer(config.maxReadBytes)
    this.scrollback = new BoundedTextBuffer(config.scrollbackMaxBytes, config.scrollbackLines)
    terminal.output.on('data', this.onTerminalData)
    terminal.output.once('end', this.onTerminalEnd)
    terminal.output.once('error', this.onTerminalError)
    this.completion = terminal.done.then(
      outcome => this.onExit(outcome),
      (error: unknown) => { this.onTransportFailure(error) },
    )
  }

  /**
   * Count of output chunks that carried the private prompt marker control
   * sequence since spawn. It only grows, across sends, and printable text
   * that spells the marker never counts.
   * @returns the marker-bearing chunk count.
   */
  get promptMarkers(): number {
    return this.promptMarkerCount
  }

  /**
   * Capture startup output through the same readiness contract as later sends.
   * @param signal - optional cancellation while the shell reaches its first prompt.
   * @returns Resolves after startup readiness; rejects on exit or readiness timeout.
   */
  async initialize(signal?: AbortSignal): Promise<void> {
    this.initializing = true
    try {
      const operation = this.startSend({ text: '', submit: false, ...signal !== undefined ? { signal } : {} })
      const result = await operation.done
      if (result.waitReason === 'session_exit') throw new Error('PTY shell exited during startup')
      if (result.waitReason === 'timeout') throw new Error('PTY shell did not reach readiness before startup timeout')
      this.motd = result.viewport
    } catch (error: unknown) {
      signal?.throwIfAborted()
      throw error
    } finally {
      this.initializing = false
    }
  }

  startSend(request: TerminalSendRequest): TerminalSendOperation {
    if (this.closing) throw new Error('PTY session is closing')
    if (this.statusValue.kind === 'exited') throw new Error('PTY session has exited')
    if (this.active !== undefined) {
      const draining = this.activeWrite !== undefined
        ? ' or draining provider write'
        : this.interrupting !== undefined
          ? ' or draining foreground interrupt'
          : ''
      throw new TerminalError(`PTY session already has an active send${draining}`, 'SEND_ACTIVE')
    }
    if (request.signal?.aborted === true) throw new Error('PTY send aborted before write')

    const operation = new LocalSendOperation(
      this.config.maxReadBytes,
      Date.now(),
      () => { this.interrupt(operation) },
    )
    this.active = operation
    this.resetReadinessEvidence()

    if (request.signal !== undefined) {
      const onAbort = (): void => { operation.cancel() }
      request.signal.addEventListener('abort', onAbort, { once: true })
      this.activeAbort = () => request.signal?.removeEventListener('abort', onAbort)
    }
    this.activeDeadlineTimer = setTimeout(() => {
      if (this.active === operation) {
        this.settleActive('timeout', this.activeWrite !== undefined || this.interrupting === operation)
      }
    }, this.config.timeoutMs)
    void this.beginSend(operation, request)
    return operation
  }

  private async beginSend(operation: LocalSendOperation, request: TerminalSendRequest): Promise<void> {
    let foreground: SubprocessTerminalForeground | undefined
    try {
      foreground = await this.terminal.inspectForeground()
    } catch (error: unknown) {
      // A pre-write inspection failure while cancellation owns the slot must not
      // release it: interruptOnce's in-flight foreground signal could land on a
      // successor's foreground group. The interrupt path's post-signal tail
      // resumes polling, whose guarded catch propagates a persistent failure.
      // A retained settled operation implies that same in-flight interrupt, so
      // this guard admits only an unsettled active send.
      if (this.active === operation && !this.closing && this.interrupting !== operation) {
        this.failActive(error)
      }
      return
    }
    try {
      if (this.active !== operation || this.closing || this.interrupting === operation) return
      operation.setInitialForeground(foreground)
      if (foreground !== undefined) this.observeForeground(foreground.processGroupId)
      const input = `${request.text}${request.submit ? '\r' : ''}`
      if (input.length > 0 && !operation.cancelRequested) {
        this.resetReadinessEvidence()
        if (SIGNAL_CHARACTERS.test(input)) {
          // The line discipline signals the group inspected above; a shell at its
          // prompt ignores Ctrl-Z and Ctrl-\ and redraws the prompt after Ctrl-C.
          const owedBefore = this.signalPrompt
          const owed = this.expectSignalPrompt()
          if (foreground !== undefined) this.settleSignalTarget(owed, owedBefore, foreground.processGroupId)
        }
        const write = this.terminal.write(input)
        this.activeWrite = write.then(() => true, () => false)
        try {
          await write
        } finally {
          this.activeWrite = undefined
        }
      }
      // Cancellation owns post-write signalling and reservation release.
      if (operation.cancelRequested) return
      if (this.active === operation && operation.settled) {
        this.clearActive()
        return
      }
      // Closing can race the awaited provider write even though static analysis sees only local assignments.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- awaited provider writes can close the session.
      if (this.active === operation && !this.closing) {
        this.pollingReady = operation
        this.schedulePoll(operation)
      }
    } catch (error: unknown) {
      if (this.active === operation && !this.closing) {
        if (operation.settled) this.clearActive()
        else this.failActive(error)
      }
    }
  }

  private resetReadinessEvidence(): void {
    this.lastOutputAt = Date.now()
    this.promptSeen = false
    this.promptTextSeen = false
    this.promptTail = ''
  }

  read(request: TerminalReadRequest): TerminalReadResult {
    const snapshot = this.scrollback.snapshot()
    const lines = snapshot.text.split('\n')
    const totalLines = snapshot.text.length === 0 ? 0 : lines.length
    const offset = request.offset ?? 0
    const count = request.count ?? 500
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('PTY read offset must be a non-negative safe integer')
    if (!Number.isSafeInteger(count) || count <= 0) throw new Error('PTY read count must be a positive safe integer')
    if (offset >= totalLines) {
      return { text: '', totalLines, lineBegin: offset, lineEnd: offset, truncated: snapshot.truncated }
    }
    const end = totalLines - offset
    const start = Math.max(0, end - count)
    const requested = lines.slice(start, end).join('\n')
    const bounded = utf8Tail(requested, this.config.maxReadBytes)
    const returnedLines = bounded.text.length === 0 ? 0 : bounded.text.split('\n').length
    return {
      text: bounded.text,
      totalLines,
      lineBegin: offset,
      lineEnd: offset + returnedLines,
      truncated: snapshot.truncated || bounded.truncated,
    }
  }

  async signal(signal: TerminalSignal): Promise<TerminalSignalResult> {
    if (this.closing) throw new Error('PTY session is closing')
    const owedBefore = this.signalPrompt
    const owed = this.expectSignalPrompt()
    try {
      const targetPgid = await this.terminal.signalForeground(signal)
      this.settleSignalTarget(owed, owedBefore, targetPgid)
      return { delivered: true, targetPgid }
    } catch (error: unknown) {
      // A rejected request delivered no signal, so it owes no prompt of its own.
      this.withdrawSignalPrompt(owed, owedBefore)
      throw error
    }
  }

  status(): TerminalSessionStatus {
    return this.statusValue
  }

  close(reason: string): Promise<void> {
    this.closing = true
    if (this.closePromise !== undefined) return this.closePromise
    const closing = this.closeOnce(reason).catch((error: unknown) => {
      this.closePromise = undefined
      this.failActive(error)
      throw error
    })
    this.closePromise = closing
    return closing
  }

  private readonly onTerminalData = (chunk: Buffer | Uint8Array | string): void => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    this.onData(this.decoder.decode(bytes, { stream: true }))
  }

  private readonly onTerminalEnd = (): void => {
    this.onData(this.decoder.decode())
    this.appendOutput(this.sanitizer.flush())
    this.outputEnded.resolve()
  }

  private readonly onTerminalError = (error: Error): void => {
    this.onTransportFailure(error)
    this.outputEnded.resolve()
  }

  private onData(data: string): void {
    const sanitized = this.sanitizer.push(data)
    if (sanitized.cursorReports !== undefined && !this.closing) this.answerCursorReports(sanitized.cursorReports)
    this.appendOutput(sanitized.text)
    if (sanitized.prompt) {
      // Bash can print PROMPT_COMMAND before the kernel publishes its return
      // to the foreground process group. Retain the marker; polling below is
      // the authority that accepts it only after bash owns the foreground.
      this.promptSeen = true
      this.signalPrompt = undefined
      this.foregroundGroups.clear()
      this.promptMarkerCount += 1
      this.promptTail = ''
      this.lastOutputAt = Date.now()
    }
    if (this.promptSeen && sanitized.promptTail !== undefined) {
      const remaining = Math.max(0, CONTROLLED_PROMPT.length + 1 - this.promptTail.length)
      this.promptTail += sanitized.promptTail.slice(0, remaining)
      if (sanitized.promptTail.length > remaining) this.promptTail = `${CONTROLLED_PROMPT}\0`
      this.promptTextSeen = this.promptTail === CONTROLLED_PROMPT
    }
  }

  private async onExit(outcome: SubprocessOutcome): Promise<void> {
    await this.outputEnded.promise
    if (this.transportFailure !== undefined) return
    this.statusValue = { kind: 'exited', exitCode: outcome.exitCode, signal: outcome.signal }
    this.settleActive('session_exit')
  }

  /**
   * Answer the shell's cursor position requests so a host that blocks on the
   * report keeps reading input; the reply rides beside any active send write.
   */
  private answerCursorReports(count: number): void {
    void this.terminal.write(CURSOR_POSITION_REPLY.repeat(count)).catch((error: unknown) => {
      if (!this.closing) this.onTransportFailure(error)
    })
  }

  private onTransportFailure(error: unknown): void {
    const failure = error instanceof Error ? error : new Error(String(error))
    this.transportFailure ??= failure
    this.statusValue = { kind: 'exited', exitCode: null, signal: null }
    this.failActive(failure)
    void this.terminal.terminate().catch(() => {})
  }

  private appendOutput(text: string): void {
    if (text.length === 0) return
    this.lastOutputAt = Date.now()
    this.scrollback.append(text)
    this.active?.append(text)
  }

  private schedulePoll(operation: LocalSendOperation, delayMs = this.config.pollIntervalMs): void {
    if (this.active !== operation || this.interrupting === operation || this.polling) return
    if (this.activeTimer !== undefined) clearTimeout(this.activeTimer)
    this.activeTimer = setTimeout(() => {
      this.activeTimer = undefined
      void this.pollReadiness(operation)
    }, delayMs)
  }

  private async pollReadiness(operation: LocalSendOperation): Promise<void> {
    if (this.active !== operation || this.polling) return
    this.polling = true
    try {
      if (this.statusValue.kind === 'exited') {
        this.settleActive('session_exit')
        return
      }
      const foreground = await this.terminal.inspectForeground()
      if (this.active !== operation || this.closing || this.interrupting === operation) return
      if (foreground !== undefined) this.observeForeground(foreground.processGroupId)
      const idleFor = Date.now() - this.lastOutputAt
      if (this.promptSeen && foreground !== undefined && this.shellPgid === undefined) {
        this.shellPgid = foreground.processGroupId
      }
      if (this.promptSeen && this.promptTextSeen && idleFor >= this.config.pollIntervalMs
        && foreground?.processGroupId === this.shellPgid) {
        this.settleActive('stdin_read')
        return
      }
      const elapsed = Date.now() - operation.startedAt
      const startupHasOutput = !this.initializing || this.scrollback.snapshot().text.length > 0
      const acceptsStdinWait = startupHasOutput && foreground !== undefined
        && operation.acceptsStdinWait(foreground.processGroupId, foreground.inputWaiting)
      if (elapsed >= this.config.exactProbeAfterMs && acceptsStdinWait) {
        this.settleActive('stdin_read')
        return
      }
      // A prompt candidate can race bash's foreground handoff, but an interactive
      // child also inherits PROMPT_COMMAND. Silence therefore remains the bound
      // on waiting for shell ownership instead of letting a child marker suppress
      // readiness until the absolute timeout.
      const handoffGrace = this.promptSeen ? this.config.handoffGraceMs : 0
      // Until the post-signal prompt, the shell's group or a group first seen
      // after the signal (a PROMPT_COMMAND child) means bash is still finishing
      // the interrupted command and has not read submitted input; only the
      // prompt or the timeout settles the send. A surviving signalled child keeps
      // the silence fallback, and observeForeground drops the owed prompt once
      // an enclosing nested shell regains the foreground.
      const owed = this.signalPrompt
      const awaitingSignalPrompt = owed !== undefined && foreground !== undefined
        && (foreground.processGroupId === this.shellPgid || !owed.knownGroups.has(foreground.processGroupId))
      if (startupHasOutput && !awaitingSignalPrompt && idleFor >= this.config.idleSilenceMs + handoffGrace) {
        this.settleActive('inferred_idle')
      }
    } catch (error: unknown) {
      if (this.active === operation && !this.closing && this.interrupting !== operation) this.failActive(error)
    } finally {
      this.polling = false
      const active = this.active
      // Awaited provider inspection can clear or replace the active send despite static analysis.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- awaited inspection can replace the active send.
      if (active !== undefined && this.pollingReady === active) this.schedulePoll(active)
    }
  }

  private settleActive(waitReason: TerminalWaitReason, retainOwnership = false): void {
    const operation = this.active
    if (operation === undefined) return
    const scrollbackTruncated = this.scrollback.snapshot().truncated
    if (retainOwnership) {
      this.stopPolling()
      this.activeAbort?.()
      this.activeAbort = undefined
    } else {
      this.clearActive()
    }
    operation.settle(waitReason, this.statusValue, scrollbackTruncated)
  }

  private stopPolling(): void {
    this.stopReadinessPolling()
    if (this.activeDeadlineTimer !== undefined) clearTimeout(this.activeDeadlineTimer)
    this.activeDeadlineTimer = undefined
  }

  private stopReadinessPolling(): void {
    if (this.activeTimer !== undefined) clearTimeout(this.activeTimer)
    this.activeTimer = undefined
    this.pollingReady = undefined
  }

  private clearActive(): void {
    const operation = this.active
    this.stopPolling()
    this.activeAbort?.()
    this.activeAbort = undefined
    if (this.interrupting === operation) this.interrupting = undefined
    this.pollingReady = undefined
    this.active = undefined
  }

  private failActive(error: unknown): void {
    const operation = this.active
    if (operation === undefined) return
    this.clearActive()
    operation.fail(error)
  }

  private interrupt(operation: LocalSendOperation): void {
    if (this.active !== operation) return
    this.interrupting = operation
    this.stopReadinessPolling()
    void this.interruptOnce(operation)
  }

  private async interruptOnce(operation: LocalSendOperation): Promise<void> {
    try {
      const activeWrite = this.activeWrite
      if (activeWrite !== undefined && !await activeWrite) return
      const owedBefore = this.signalPrompt
      const owed = this.expectSignalPrompt()
      const targetPgid = await this.terminal.signalForeground('SIGINT')
      this.settleSignalTarget(owed, owedBefore, targetPgid)
    } catch (error: unknown) {
      if (this.active === operation && !this.closing) this.onTransportFailure(error)
      return
    } finally {
      if (this.interrupting === operation) this.interrupting = undefined
    }
    if (this.active === operation && operation.settled) {
      this.clearActive()
    } else if (this.active === operation && !this.closing) {
      this.pollingReady = operation
      this.schedulePoll(operation, 0)
    }
  }

  /**
   * Record that bash owes a prompt for the foreground signal about to be sent.
   * @returns the owed-prompt record, or undefined outside the bash dialect.
   */
  private expectSignalPrompt(): SignalPrompt | undefined {
    if (this.config.shellDialect !== 'bash') return undefined
    this.signalPrompt = { knownGroups: new Set(this.foregroundGroups), targetPgid: undefined }
    return this.signalPrompt
  }

  /**
   * Attach the signalled group to its owed-prompt record. A signal to the
   * shell's own group owes no prompt of its own: interactive bash ignores
   * SIGTERM, SIGTSTP, and SIGQUIT and prints no prompt for them, and after
   * SIGINT it prints its prompt once `PROMPT_COMMAND` has run. A SIGINT sent to
   * the shell's own group is therefore not awaited: when its prompt arrives
   * later than the silence bound, readiness settles on silence first. The
   * [Agent Note](../../../../.agents/notes/implemented/bug-fix/2026-12-10-post-signal-silence-waits-for-the-shell-prompt.md)
   * records that accepted gap.
   */
  private settleSignalTarget(owed: SignalPrompt | undefined, previous: SignalPrompt | undefined, targetPgid: number): void {
    if (owed === undefined) return
    if (targetPgid === this.shellPgid) {
      this.withdrawSignalPrompt(owed, previous)
      return
    }
    owed.targetPgid = targetPgid
    owed.knownGroups.add(targetPgid)
  }

  /**
   * Record a group observed owning the foreground. Once the provider reports
   * the signalled group, a group known before the owed prompt's signal that is
   * neither the shell's nor the signalled one is an enclosing nested shell that
   * regained the terminal, so bash's prompt is not near and the owed prompt is
   * dropped.
   */
  private observeForeground(group: number): void {
    this.foregroundGroups.add(group)
    const owed = this.signalPrompt
    if (owed?.targetPgid !== undefined && group !== this.shellPgid && group !== owed.targetPgid
      && owed.knownGroups.has(group)) {
      this.signalPrompt = undefined
    }
  }

  /** Restore the previous owed prompt unless a prompt marker already cleared this one. */
  private withdrawSignalPrompt(owed: SignalPrompt | undefined, previous: SignalPrompt | undefined): void {
    if (this.signalPrompt === owed) this.signalPrompt = previous
  }

  private async closeOnce(reason: string): Promise<void> {
    // Stop readiness polling but retain the active operation: teardown settles
    // it as session_exit below, so an in-flight send is never mis-settled as
    // stdin_read/inferred_idle/timeout during the grace period.
    this.stopPolling()
    try {
      await this.terminal.terminate()
    } catch (error: unknown) {
      throw new Error(`PTY cleanup failed (${reason})`, { cause: error })
    }
    // Quiescence is the active send's terminal outcome.
    this.settleActive('session_exit')
    await this.completion
    this.terminal.output.off('data', this.onTerminalData)
    this.terminal.output.off('end', this.onTerminalEnd)
    this.terminal.output.off('error', this.onTerminalError)
    if (this.transportFailure !== undefined) throw this.transportFailure
  }
}
