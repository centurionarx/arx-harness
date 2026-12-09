/**
 * Persistent shell PTY backend over the subprocess terminal primitive, shared
 * sandbox policy, bounded output, and provider-owned session cleanup.
 * @module @arx-ai/arx-terminal-bash
 */

import { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import type { Session, SessionEvent } from '@arx-ai/arx-session'
import { TerminalBackendCleanupError } from '@arx-ai/arx-terminal'
import type { TerminalBackend, TerminalBackendSpawnSpec } from '@arx-ai/arx-terminal'
import type { SubprocessTerminalHandle, SubprocessTerminalSpawnSpec } from '@arx-ai/arx-subprocess'
import type { SandboxExecutionPolicy } from '@arx-ai/arx-sandbox'
import { effectiveSandboxMode } from '@arx-ai/arx-sandbox-policy'
import { ENCODING_PREAMBLE } from '@arx-ai/arx-pwsh-local'
import { type Config, type ResolvedConfig, resolveConfig, type ShellDialect, validateConfig } from './config.ts'
import { LocalPtySession } from './session.ts'
import { CONTROLLED_PROMPT } from './sanitize.ts'

export { Config } from './config.ts'
export type { Config as TerminalLocalConfig } from './config.ts'

/** Cordis plugin name. */
export const name = 'terminal-bash'
/** Required services: PTY registry, shared confinement policy, and process substrate. */
export const inject = ['terminals', 'sandboxPolicy', 'subprocess']

interface SandboxModeFenceState {
  pty: Context['terminals']
  sandboxPolicy: Context['sandboxPolicy']
}

const sandboxModeFences = new WeakMap<Agent, SandboxModeFenceState>()

function ensureSandboxModeFence(ctx: Context, owner: Agent): void {
  const existing = sandboxModeFences.get(owner)
  if (existing !== undefined) {
    existing.pty = ctx.terminals
    existing.sandboxPolicy = ctx.sandboxPolicy
    return
  }
  const state: SandboxModeFenceState = { pty: ctx.terminals, sandboxPolicy: ctx.sandboxPolicy }
  sandboxModeFences.set(owner, state)
  owner.ctx.on('internal/dispatch', (_mode, eventName, args) => {
    if (eventName !== 'session/event') return
    const [session, event] = args as [Session, SessionEvent]
    if (session !== owner.session || event.type !== 'sandbox/mode') return
    const currentMode = effectiveSandboxMode(session.events) ?? state.sandboxPolicy.defaultMode
    if (event.data.mode === currentMode || !state.pty.hasOwnerActivity(owner)) return
    throw new Error(
      `cannot change sandbox mode from "${currentMode}" to "${event.data.mode}" while persistent terminal sessions are open or being created; wait for creation to settle and close them first`,
    )
  }, { global: true })
}

function childEnvironment(spec: TerminalBackendSpawnSpec, dialect: ShellDialect): Record<string, string> {
  // The subprocess provider supplies its own scrubbed ambient base; these are
  // deliberate terminal-specific overrides layered after it.
  const common = {
    TERM: 'dumb',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    ARX_SHELL: '1',
    ARX_SESSION_ID: spec.owner.id,
    ARX_PTY_SESSION_ID: spec.sessionId,
  }
  if (dialect === 'pwsh') {
    // pwsh ignores PS1/PROMPT_COMMAND; its prompt is installed by the startup
    // bootstrap instead, and NO_COLOR keeps the renderer quiet.
    return { ...common, NO_COLOR: '1' }
  }
  return {
    ...common,
    PS1: CONTROLLED_PROMPT,
    // Re-asserting PS1 after the marker keeps prompt readiness working when a
    // command overwrote the shell variable: bash runs PROMPT_COMMAND before
    // rendering each prompt, so an override never survives to the next prompt.
    PROMPT_COMMAND: `printf "\\033]133;D;%s\\007" "$?"; PS1='${CONTROLLED_PROMPT}'`,
    BASH_SILENCE_DEPRECATION_WARNING: '1',
  }
}

/**
 * The pwsh prompt function that emits the shared OSC `133;D;` + BEL marker
 * before every prompt, mirroring bash's PROMPT_COMMAND. `[char]27`/`[char]7`
 * build the control bytes at runtime because raw ESC characters in submitted
 * input are unreliable under PSReadLine.
 */
export const PWSH_PROMPT_SETUP =
  "function prompt { [Console]::Write([char]27 + ']133;D;' + [int]$LASTEXITCODE + [char]7); '" + CONTROLLED_PROMPT + "' }"

/**
 * PSReadLine settings the bootstrap applies before any command: inline
 * prediction renders text from earlier sessions' history into the echo, and
 * saved history would write the model's commands into the user's own
 * history file. Guarded so a host without the module runs the same line.
 */
export const PWSH_READLINE_SETUP =
  'if (Get-Module PSReadLine) { Set-PSReadLineOption -PredictionSource None -HistorySaveStyle SaveNothing }; '

/** The setup source that precedes the quoted prompt literal, ending at its opening quote. */
const PROMPT_LITERAL_LEAD = PWSH_PROMPT_SETUP.slice(0, PWSH_PROMPT_SETUP.indexOf(`'${CONTROLLED_PROMPT}'`) + 1)

/**
 * Whether retained output ends at a prompt the shell printed. The trailing
 * text, without trailing whitespace, must end with the controlled prompt.
 * The bootstrap echoes its own prompt function, whose source contains the
 * prompt text, and a redraw stalled at that literal also ends with it, so
 * one of two proofs must hold. With a prompt marker received since the setup
 * write, the installed prompt function has run: under the default
 * `-NoProfile` arguments nothing else writes the marker, the echo carries it
 * only as printable source, so the trailing prompt is accepted wherever it
 * falls relative to the echo.
 * Without a marker, the prompt must be the whole last line and the text
 * before it, with line breaks removed, must not end with the setup source
 * that leads into the prompt literal. That proof serves a host that prints
 * the prompt without the marker, as the Windows read-only sandbox may when
 * it denies `[Console]::`; no real pwsh host of that kind is measured.
 * Only complete retained output proves that: one send's viewport can begin
 * inside the echoed source.
 * @param retained - retained scrollback text, oldest first.
 * @param markerSinceSetup - whether a prompt marker arrived after the setup write.
 * @returns true when the output ends at the controlled prompt and not at the echoed literal.
 */
function endsAtShellPrompt(retained: string, markerSinceSetup: boolean): boolean {
  const trimmed = retained.trimEnd()
  if (!trimmed.endsWith(CONTROLLED_PROMPT.trimEnd())) return false
  if (markerSinceSetup) return true
  const lineStart = trimmed.lastIndexOf('\n') + 1
  if (trimmed.slice(lineStart) !== CONTROLLED_PROMPT.trimEnd()) return false
  return !trimmed.slice(0, lineStart).replaceAll('\n', '').endsWith(PROMPT_LITERAL_LEAD)
}

/** UTF-16 code units of retained output a startup timeout reports. */
const STARTUP_TIMEOUT_TAIL_CHARS = 200

/**
 * Build the pwsh startup timeout error. It reports the prompt markers counted
 * since the setup write and the last {@link STARTUP_TIMEOUT_TAIL_CHARS}
 * UTF-16 code units of retained output as a JSON string, which escapes
 * control characters and a split surrogate, so a failed startup shows what
 * the shell printed instead of its prompt. The tail is the sanitized output a
 * terminal read returns.
 * @param retained - retained scrollback text, oldest first.
 * @param markersSinceSetup - prompt markers counted after the setup write.
 * @returns the startup timeout error.
 */
function startupTimeoutError(retained: string, markersSinceSetup: number): Error {
  const tail = retained.slice(-STARTUP_TIMEOUT_TAIL_CHARS)
  return new Error(
    'PTY shell did not reach readiness before startup timeout '
    + `(prompt markers since setup: ${markersSinceSetup}; last output: ${JSON.stringify(tail)})`,
  )
}

function spawnArgv(ctx: Context, config: ResolvedConfig, policy: SandboxExecutionPolicy): string[] {
  const argv = [config.shellPath, ...config.shellArgs]
  if (policy.mode === 'danger-full-access') return argv
  const sandbox = ctx.get('sandbox')
  if (sandbox === undefined) {
    throw new Error(`terminal-bash: sandbox mode "${policy.mode}" requires a ctx.sandbox provider in the execution world`)
  }
  // Re-state the discriminant because object spread does not preserve its narrowed type.
  return sandbox.confine(argv, { ...policy, mode: policy.mode }).argv
}

// TODO(pty-initialize-race-home): Fold this outer abort race into
// LocalPtySession.initialize when the send-state consolidation lands; the
// session already owns the send lifecycle the race protects.
async function startupSession(
  session: LocalPtySession,
  dialect: ShellDialect,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const start = async (): Promise<void> => {
    if (dialect === 'bash') {
      await session.initialize(signal)
      return
    }
    // pwsh cannot install its prompt from the environment: write the prompt
    // function through the session and wait for the first marker prompt,
    // which is also the readiness contract of the bash initialize path. The
    // first send also pins UTF-8 output (the shared pwsh-local preamble)
    // before anything runs: the session decode path treats PTY bytes as
    // UTF-8, and an un-pinned console writes its host code page for
    // non-ASCII output. The banner-to-prompt gap can outlast the silence
    // bound, so the wait loops over follow-up sends until the retained
    // scrollback ends at the shell's prompt; it holds every viewport and any
    // output that arrived between sends, and the echoed setup line can span
    // sends. No follow-up send starts once the send timeout has elapsed
    // since the first one, which also bounds the Enters below. Only
    // markers counted after the setup write prove that the installed prompt
    // function ran.
    const startedAt = Date.now()
    let setupSent = false
    let markersBeforeSetup = 0
    let retained = ''
    let viewport = ''
    for (;;) {
      if (!setupSent) markersBeforeSetup = session.promptMarkers
      // Real pwsh on Linux was measured to echo the whole setup line with
      // nothing after it and run it only on a later Enter. A follow-up
      // presses Enter only in that state: no marker since the setup write
      // and retained output ending exactly at the echoed setup source.
      // Accepting a line is inferred, not measured, to write a line break
      // after the echo, which keeps an accepted but slow setup from drawing
      // an extra Enter; an accept whose line break is itself delayed past
      // the silence bound looks like the stall and still draws one.
      const pressEnter = !setupSent
        || (session.promptMarkers === markersBeforeSetup && retained.endsWith(PWSH_PROMPT_SETUP))
      const operation = session.startSend({
        text: setupSent ? '' : ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP,
        submit: pressEnter,
        ...signal !== undefined ? { signal } : {},
      })
      setupSent = true
      const result = await operation.done
      if (result.waitReason === 'session_exit') throw new Error('PTY shell exited during startup')
      retained = session.read({ offset: 0, count: 20 }).text
      const markersSinceSetup = session.promptMarkers - markersBeforeSetup
      if (result.waitReason === 'timeout') throw startupTimeoutError(retained, markersSinceSetup)
      viewport = result.viewport
      if (endsAtShellPrompt(retained, markersSinceSetup > 0)) break
      if (Date.now() - startedAt >= timeoutMs) throw startupTimeoutError(retained, markersSinceSetup)
    }
    session.motd = viewport
  }
  if (signal === undefined) {
    await start()
    return
  }
  const aborted = Promise.withResolvers<never>()
  const onAbort = (): void => { aborted.reject(signal.reason) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    signal.throwIfAborted()
    await Promise.race([start(), aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/** Local shell backend registered under the configured type. */
export class BashTerminalBackend implements TerminalBackend {
  readonly type: string

  constructor(
    private readonly ctx: Context,
    private readonly config: ResolvedConfig,
    private readonly spawnTerminal: (
      spec: SubprocessTerminalSpawnSpec,
    ) => Promise<SubprocessTerminalHandle> = spec => ctx.subprocess.spawnTerminal(spec),
    private readonly createSession: (
      terminal: SubprocessTerminalHandle,
      config: ResolvedConfig,
    ) => LocalPtySession = (terminal, config) => new LocalPtySession(terminal, config),
  ) {
    this.type = config.backendType
  }

  async spawn(spec: TerminalBackendSpawnSpec): Promise<LocalPtySession> {
    spec.signal?.throwIfAborted()
    ensureSandboxModeFence(this.ctx, spec.owner)
    const policy = this.ctx.sandboxPolicy.resolve({ session: spec.owner.session })
    const argv = spawnArgv(this.ctx, this.config, policy)
    if (argv[0] === undefined) throw new Error('terminal-bash: sandbox returned empty argv')
    const terminal = await this.spawnTerminal({
      argv,
      cwd: spec.cwd ?? policy.workspaceRoot,
      env: childEnvironment(spec, this.config.shellDialect),
      rows: this.config.rows,
      cols: this.config.cols,
      graceMs: this.config.disposeGraceMs,
      signal: spec.signal,
    })
    const session = this.createSession(terminal, this.config)
    try {
      await startupSession(session, this.config.shellDialect, this.config.timeoutMs, spec.signal)
      return session
    } catch (error) {
      try {
        await session.close('PTY startup failed')
      } catch (closeError: unknown) {
        throw new TerminalBackendCleanupError(error, closeError)
      }
      throw error
    }
  }
}

/** Register the local PTY backend. */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config)
  validateConfig(resolved)
  ctx.terminals.registerBackend(new BashTerminalBackend(ctx, resolved))
}
