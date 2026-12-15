import { describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { resolve } from 'node:path'
import { Context } from '@arx-ai/cordis'
import Loader from '@arx-ai/cordis-plugin-loader'
import SessionStore, { Session, SessionId } from '@arx-ai/arx-session'
import AgentRegistry, { Inbox, type Agent } from '@arx-ai/arx-agent'
import SandboxProvider from '@arx-ai/arx-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@arx-ai/arx-sandbox'
import SandboxPolicyService, { setSandboxMode } from '@arx-ai/arx-sandbox-policy'
import TerminalSessionService, { TerminalBackendCleanupError, TerminalSessionId } from '@arx-ai/arx-terminal'
import type { TerminalSendRequest, TerminalWaitReason } from '@arx-ai/arx-terminal'
import { BashTerminalBackend, PWSH_PROMPT_SETUP, PWSH_READLINE_SETUP } from '@arx-ai/arx-terminal-bash'
import { ENCODING_PREAMBLE } from '@arx-ai/arx-pwsh-local'
import * as ptyLocal from '@arx-ai/arx-terminal-bash'
import type { ResolvedConfig } from '@arx-ai/arx-terminal-bash/src/config.ts'
import { MIN_MAX_READ_BYTES, MIN_SCROLLBACK_LINES, PROMPT_LITERAL_LEAD, STARTUP_READ_LINES } from '@arx-ai/arx-terminal-bash/src/pwsh-setup.ts'
import type { LocalPtySession } from '@arx-ai/arx-terminal-bash/src/session.ts'
import { SubprocessRuntime } from '@arx-ai/arx-subprocess'
import type {
  SubprocessHandle,
  SubprocessSpawnSpec,
  SubprocessTerminalHandle,
  SubprocessTerminalSpawnSpec,
} from '@arx-ai/arx-subprocess'

class EmptySandbox extends SandboxProvider {
  confine(_argv: readonly string[], _policy: SandboxPolicy): ConfinedArgv {
    return { argv: [], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

class RecordingSandbox extends SandboxProvider {
  calls: { argv: readonly string[]; policy: SandboxPolicy }[] = []

  confine(argv: readonly string[], policy: SandboxPolicy): ConfinedArgv {
    this.calls.push({ argv, policy })
    return { argv: ['/sandbox', '--', ...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

/**
 * A pwsh startup session stub that answers its sends from `step`; like a real
 * session, its retained scrollback holds every viewport in send order, and
 * its prompt marker count starts at `markersBeforeSetup` and grows for each
 * step that reports a marker. `retain.lines` keeps only that many trailing
 * lines, as `scrollbackLines` does; a read then keeps its requested line
 * count, and `retain.bytes` keeps only that many trailing UTF-8 bytes, as the
 * `maxReadBytes` read cap does.
 */
function scriptedStartupSession(
  sends: TerminalSendRequest[],
  step: (index: number) => { viewport: string; waitReason: TerminalWaitReason; marker?: boolean },
  settleMs = 0,
  markersBeforeSetup = 0,
  retain: { lines?: number; bytes?: number } = {},
): LocalPtySession {
  let scrollback = ''
  let promptMarkers = markersBeforeSetup
  return {
    motd: '',
    get promptMarkers() { return promptMarkers },
    startSend: (request: TerminalSendRequest) => {
      const { viewport, waitReason, marker } = step(sends.length)
      sends.push(request)
      scrollback += viewport
      if (marker === true) promptMarkers += 1
      const result = { viewport, waitReason, sessionStatus: { kind: 'running' as const }, truncated: false }
      return {
        done: new Promise((resolve) => {
          setTimeout(() => { resolve(result) }, settleMs)
        }),
        readOutput: () => ({ delta: '', truncated: false }),
        cancel: () => false,
      }
    },
    read: (request: { count?: number }) => {
      const retained = scrollback.split('\n').slice(-(retain.lines ?? Infinity)).slice(-(request.count ?? Infinity)).join('\n')
      return {
        text: utf8Tail(retained, retain.bytes),
        totalLines: scrollback.split('\n').length, lineBegin: 0, lineEnd: 0, truncated: false,
      }
    },
    close: () => Promise.resolve(),
  } as unknown as LocalPtySession
}

/**
 * The newest `bytes` UTF-8 bytes of `text`, as a read capped by `maxReadBytes` returns them.
 * A cut inside a multibyte character decodes to a replacement character; the fixtures are ASCII.
 */
function utf8Tail(text: string, bytes: number | undefined): string {
  if (bytes === undefined) return text
  const encoded = Buffer.from(text)
  return encoded.subarray(Math.max(0, encoded.length - bytes)).toString()
}

function config(): ResolvedConfig {
  return {
    backendType: 'shell', shellDialect: 'bash', shellPath: '/bin/bash', shellArgs: [], rows: 24, cols: 80,
    scrollbackLines: MIN_SCROLLBACK_LINES, scrollbackMaxBytes: 100, maxReadBytes: MIN_MAX_READ_BYTES,
    pollIntervalMs: 10, exactProbeAfterMs: 20, idleSilenceMs: 50, handoffGraceMs: 10, timeoutMs: 100,
    disposeGraceMs: 10,
  }
}

function agent(ctx: Context, cwd?: string): Agent {
  const id = SessionId('agent')
  const session = Session.create(id, undefined, { version: 0, id, createdAt: 0, ...cwd === undefined ? {} : { cwd } })
  return {
    id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx,
    send: () => {},
    followup: () => {}, steer: () => {}, inject: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

function terminalHandle(): SubprocessTerminalHandle {
  const output = new PassThrough()
  return {
    pid: 123,
    output,
    done: Promise.resolve({ exitCode: 0, signal: null }),
    write: async () => {},
    inspectForeground: async () => ({ processGroupId: 123, inputWaiting: true }),
    signalForeground: async () => 123,
    terminate: async () => { output.end() },
  }
}

class StubSubprocessRuntime extends SubprocessRuntime {
  async resolveExecutable(command: string): Promise<string> { return command }
  spawn(_spec: SubprocessSpawnSpec): SubprocessHandle { throw new Error('unused') }
  async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return terminalHandle()
  }
}

function spec(owner: Agent, signal?: AbortSignal) {
  return {
    sessionId: TerminalSessionId('pty-1'), owner, type: 'shell',
    ...signal !== undefined ? { signal } : {},
  }
}

function stubLocalSession(initialize: () => Promise<void> = () => Promise.resolve()): LocalPtySession {
  return {
    motd: '',
    initialize,
    startSend: () => { throw new Error('unused') },
    read: () => { throw new Error('unused') },
    signal: () => Promise.resolve({ delivered: true, targetPgid: 1 }),
    status: () => ({ kind: 'running' as const }),
    close: () => Promise.resolve(),
  } as unknown as LocalPtySession
}

function registerStubLocalBackend(ctx: Context, createSession: () => LocalPtySession) {
  return ctx.inject(['terminals', 'sandbox', 'sandboxPolicy', 'subprocess'], (providerCtx) => {
    providerCtx.terminals.registerBackend(new BashTerminalBackend(
      providerCtx,
      { ...config(), backendType: 'stub' },
      async () => terminalHandle(),
      createSession,
    ))
  })
}

describe('BashTerminalBackend startup rollback', () => {
  it('rejects pre-aborted setup and empty sandbox argv', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: '/tmp' })
    const backend = new BashTerminalBackend(ctx, config(), async () => terminalHandle())
    const controller = new AbortController()
    const abortReason = new Error('spawn aborted')
    controller.abort(abortReason)
    await expect(backend.spawn(spec(agent(ctx), controller.signal))).rejects.toBe(abortReason)
    await expect(backend.spawn(spec(agent(ctx)))).rejects.toThrow('empty argv')
  })

  it('closes failed startup and aggregates cleanup failure', async () => {
    const ctx = new Context()
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    const spawnTerminal = async (): Promise<SubprocessTerminalHandle> => terminalHandle()

    const closed = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const failed = { initialize: () => Promise.reject(new Error('startup failed')), close: closed } as unknown as LocalPtySession
    const backend = new BashTerminalBackend(ctx, config(), spawnTerminal, () => failed)
    await expect(backend.spawn(spec(agent(ctx)))).rejects.toThrow('startup failed')
    expect(closed).toHaveBeenCalledWith('PTY startup failed')

    const startupFailure = new Error('startup failed')
    const cleanupFailure = new Error('cleanup failed')
    const doublyFailed = {
      initialize: () => Promise.reject(startupFailure),
      close: () => Promise.reject(cleanupFailure),
    } as unknown as LocalPtySession
    const aggregate = new BashTerminalBackend(ctx, config(), spawnTerminal, () => doublyFailed)
    await expect(aggregate.spawn(spec(agent(ctx)))).rejects.toEqual(expect.objectContaining({
      name: 'TerminalBackendCleanupError',
      spawnError: startupFailure,
      cleanupError: cleanupFailure,
    } satisfies Partial<TerminalBackendCleanupError>))
  })

  it('starts startup rollback when cancellation wins a stalled initialization', async () => {
    const ctx = new Context()
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    const initialization = Promise.withResolvers<undefined>()
    const initializationStarted = Promise.withResolvers<undefined>()
    const close = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const session = {
      initialize: () => {
        initializationStarted.resolve(undefined)
        return initialization.promise
      },
      close,
    } as unknown as LocalPtySession
    const backend = new BashTerminalBackend(ctx, config(), async () => terminalHandle(), () => session)
    const controller = new AbortController()
    const reason = new Error('cancel stalled startup')

    const spawning = backend.spawn(spec(agent(ctx), controller.signal))
    await initializationStarted.promise
    controller.abort(reason)

    await expect(spawning).rejects.toBe(reason)
    expect(close).toHaveBeenCalledWith('PTY startup failed')
    initialization.resolve(undefined)
  })

  it('wraps confined argv, scrubs the environment, and returns initialized sessions', async () => {
    const ctx = new Context()
    await ctx.plugin(RecordingSandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: '/workspace' })
    const terminal = terminalHandle()
    let spawned: SubprocessTerminalSpawnSpec | undefined
    const spawnTerminal = async (spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> => {
      spawned = spec
      return terminal
    }
    const initialized = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const session = { initialize: initialized } as unknown as LocalPtySession
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellArgs: ['-i'] },
      spawnTerminal,
      () => session,
    )
    const previous = process.env.PTY_TEST_SECRET
    process.env.PTY_TEST_SECRET = 'must-not-leak'
    try {
      expect(await backend.spawn({ ...spec(agent(ctx)), cwd: '/work' })).toBe(session)
    } finally {
      if (previous === undefined) delete process.env.PTY_TEST_SECRET
      else process.env.PTY_TEST_SECRET = previous
    }

    expect(spawned).toMatchObject({
      argv: ['/sandbox', '--', '/bin/bash', '-i'],
      cols: 80,
      rows: 24,
      cwd: '/work',
      graceMs: 10,
      env: {
        TERM: 'dumb', PAGER: 'cat', GIT_PAGER: 'cat', PS1: 'arx> ', BASH_SILENCE_DEPRECATION_WARNING: '1',
        PROMPT_COMMAND: 'printf "\\033]133;D;%s\\007" "$?"; PS1=\'arx> \'',
        ARX_SHELL: '1', ARX_SESSION_ID: 'agent', ARX_PTY_SESSION_ID: 'pty-1',
      },
    })
    expect(spawned?.env?.PTY_TEST_SECRET).toBeUndefined()
    expect(initialized).toHaveBeenCalledWith(undefined)
    expect((ctx.sandbox as RecordingSandbox).calls).toEqual([{
      argv: ['/bin/bash', '-i'],
      policy: { mode: 'workspace-write', sessionId: 'agent', workspaceRoot: resolve('/workspace') },
    }])
  })

  it('resolves session mode and root together before wrapping the shell', async () => {
    const ctx = new Context()
    await ctx.plugin(RecordingSandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: '/deployment-fallback' })
    const terminal = terminalHandle()
    let spawned: SubprocessTerminalSpawnSpec | undefined
    const spawnTerminal = async (spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> => {
      spawned = spec
      return terminal
    }
    const initialized = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const session = { initialize: initialized } as unknown as LocalPtySession
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellArgs: ['-i'] },
      spawnTerminal,
      () => session,
    )
    const owner = agent(ctx, '/session-workspace')
    setSandboxMode(owner.session, 'workspace-write')
    expect(await backend.spawn(spec(owner))).toBe(session)

    expect(spawned).toMatchObject({
      argv: ['/sandbox', '--', '/bin/bash', '-i'],
      cwd: resolve('/session-workspace'),
    })
    expect((ctx.sandbox as RecordingSandbox).calls).toEqual([{
      argv: ['/bin/bash', '-i'],
      policy: { mode: 'workspace-write', sessionId: 'agent', workspaceRoot: resolve('/session-workspace') },
    }])
  })

  it('rejects a confined spawn without a sandbox provider', async () => {
    const confinedCtx = new Context()
    await confinedCtx.plugin(SandboxPolicyService, { mode: 'workspace-write', workspaceRoot: '/workspace' })
    const confined = new BashTerminalBackend(
      confinedCtx,
      config(),
      async () => { throw new Error('terminal spawn must not run') },
      () => stubLocalSession(),
    )
    await expect(confined.spawn(spec(agent(confinedCtx)))).rejects.toThrow(
      'sandbox mode "workspace-write" requires a ctx.sandbox provider in the execution world',
    )
  })

  it('forwards terminal allocation cancellation directly', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })

    const publishedController = new AbortController()
    let publishedSignal: AbortSignal | undefined
    const published = new BashTerminalBackend(
      ctx,
      config(),
      async (spawnSpec) => {
        publishedSignal = spawnSpec.signal
        return terminalHandle()
      },
      () => stubLocalSession(),
    )
    await published.spawn(spec(agent(ctx), publishedController.signal))
    expect(publishedSignal).toBe(publishedController.signal)
    publishedController.abort(new Error('originating turn ended'))
    expect(publishedSignal?.aborted).toBe(true)

    const pendingController = new AbortController()
    const seen = Promise.withResolvers<AbortSignal>()
    const pending = new BashTerminalBackend(
      ctx,
      config(),
      async spawnSpec => await new Promise<SubprocessTerminalHandle>((_resolve, reject) => {
        const setupSignal = spawnSpec.signal as AbortSignal
        seen.resolve(setupSignal)
        const onAbort = (): void => {
          reject(setupSignal.reason instanceof Error ? setupSignal.reason : new Error(String(setupSignal.reason)))
        }
        setupSignal.addEventListener('abort', onAbort, { once: true })
      }),
      () => stubLocalSession(),
    )
    const spawning = pending.spawn(spec(agent(ctx), pendingController.signal))
    const pendingSignal = await seen.promise
    const reason = new Error('cancel pending allocation')
    pendingController.abort(reason)
    await expect(spawning).rejects.toBe(reason)
    expect(pendingSignal.aborted).toBe(true)
  })

  it('composes the default local session around a spawned terminal', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const output = new PassThrough()
    const outcome = Promise.withResolvers<{ exitCode: number | null; signal: NodeJS.Signals | null }>()
    const terminal: SubprocessTerminalHandle = {
      pid: 123,
      output,
      done: outcome.promise,
      write: async () => {},
      inspectForeground: async () => ({ processGroupId: 123, inputWaiting: true }),
      signalForeground: async () => 123,
      async terminate() {
        output.end()
        outcome.resolve({ exitCode: null, signal: 'SIGTERM' })
      },
    }
    queueMicrotask(() => { output.write(Buffer.from('\x1b]133;D;0\x07arx> ')) })
    const backend = new BashTerminalBackend(
      ctx,
      config(),
      async () => terminal,
    )
    const session = await backend.spawn(spec(agent(ctx)))
    expect(session.motd).toBe('arx> ')
    await session.close('test complete')
  })

  it('bootstraps a pwsh dialect through the prompt function and scrubs bash-only env', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    let spawned: SubprocessTerminalSpawnSpec | undefined
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, () => ({ viewport: 'setup-echo\narx> ', waitReason: 'stdin_read' }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async (spec) => { spawned = spec; return terminalHandle() },
      () => session,
    )
    expect(await backend.spawn(spec(agent(ctx)))).toBe(session)
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({ text: ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP, submit: true })
    expect(session.motd).toBe('setup-echo\narx> ')
    expect(spawned?.env).toMatchObject({
      TERM: 'dumb', NO_COLOR: '1', ARX_SHELL: '1', ARX_SESSION_ID: 'agent', ARX_PTY_SESSION_ID: 'pty-1',
    })
    expect(spawned?.env?.PS1).toBeUndefined()
    expect(spawned?.env?.PROMPT_COMMAND).toBeUndefined()
  })

  it('keeps waiting for the marker prompt when the first send settles on silence', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => ({
      viewport: index > 0 ? 'arx> ' : 'PowerShell 7.6.4\n', waitReason: 'inferred_idle',
    }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ text: '', submit: false })
    expect(session.motd).toBe('arx> ')
  })

  it('keeps waiting when the echoed setup line stalls at the prompt text', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => ({
      viewport: index > 0 ? " ' }\narx> " : "PS> function prompt { 'arx>", waitReason: 'inferred_idle',
    }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ text: '', submit: false })
    expect(session.motd).toBe(" ' }\narx> ")
  })

  it('keeps waiting when a row break leaves the echoed prompt text on its own line', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const echoLead = PWSH_PROMPT_SETUP.slice(0, PWSH_PROMPT_SETUP.indexOf("'arx>") + 1)
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => ({
      viewport: index > 0 ? " ' }\narx> " : `PS> ${echoLead}\narx>`, waitReason: 'inferred_idle',
    }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(2)
    expect(session.motd).toBe(" ' }\narx> ")
  })

  it.each([
    { label: 'keeps waiting at the minimum read cap', maxReadBytes: MIN_MAX_READ_BYTES, sendCount: 2 },
    { label: 'accepts the echo when the read cap cuts the echoed lead', maxReadBytes: Buffer.byteLength(`${PROMPT_LITERAL_LEAD}\narx> `) - 1, sendCount: 1 },
    { label: 'accepts the echo when only the prompt line is retained', scrollbackLines: 1, sendCount: 1 },
  ])('$label for a marker-less whole-line prompt after the echoed literal', async ({ maxReadBytes, scrollbackLines, sendCount }) => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const defaults = config()
    const backend = new BashTerminalBackend(
      ctx,
      {
        ...defaults, shellDialect: 'pwsh', shellPath: 'pwsh',
        maxReadBytes: maxReadBytes ?? defaults.maxReadBytes, scrollbackLines: scrollbackLines ?? defaults.scrollbackLines,
      },
      async () => terminalHandle(),
      (_terminal, resolved) => scriptedStartupSession(sends, index => ({
        viewport: index > 0 ? " ' }\narx> " : `PS> ${PROMPT_LITERAL_LEAD}\narx> `, waitReason: 'inferred_idle',
      }), 0, 0, { lines: resolved.scrollbackLines, bytes: resolved.maxReadBytes }),
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(sendCount)
  })

  it.each([
    { label: 'keeps waiting at the minimum retained line count', scrollbackLines: MIN_SCROLLBACK_LINES, sendCount: 2 },
    { label: 'accepts the echo when one line fewer than the startup read drops a row of the echoed lead', scrollbackLines: MIN_SCROLLBACK_LINES - 1, sendCount: 1 },
  ])('$label for a lead broken into every startup-read row before a marker-less prompt line', async ({ scrollbackLines, sendCount }) => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const rowCount = STARTUP_READ_LINES - 1
    const edge = (row: number): number => Math.floor(row * PROMPT_LITERAL_LEAD.length / rowCount)
    const rows = Array.from({ length: rowCount }, (_, row) => PROMPT_LITERAL_LEAD.slice(edge(row), edge(row + 1)))
    const echo = `${rows.join('\n')}\narx> `
    // Each row break takes a byte of the read cap, so the cap holds the whole row-broken echo.
    const maxReadBytes = Buffer.byteLength(echo)
    const sends: TerminalSendRequest[] = []
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh', scrollbackLines, maxReadBytes, scrollbackMaxBytes: maxReadBytes },
      async () => terminalHandle(),
      (_terminal, resolved) => scriptedStartupSession(sends, index => ({
        viewport: index > 0 ? " ' }\narx> " : echo, waitReason: 'inferred_idle',
      }), 0, 0, { lines: resolved.scrollbackLines, bytes: resolved.maxReadBytes }),
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(sendCount)
  })

  it('keeps waiting when the echoed setup line splits across sends before the prompt text', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const echoLead = PWSH_PROMPT_SETUP.slice(0, PWSH_PROMPT_SETUP.indexOf("'arx>") + 1)
    const cut = echoLead.length - 4
    const steps = [`PS> ${echoLead.slice(0, cut)}`, `${echoLead.slice(cut)}\narx>`, " ' }\narx> "]
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => ({ viewport: steps[index] ?? '', waitReason: 'inferred_idle' }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(3)
    expect(session.motd).toBe(" ' }\narx> ")
  })

  it('accepts the prompt glued to the echo once a marker arrives after the setup write', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => index > 0
      ? { viewport: " ' }arx> ", waitReason: 'stdin_read', marker: true }
      : { viewport: "PS> function prompt { 'arx>", waitReason: 'inferred_idle' })
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(2)
    expect(session.motd).toBe(" ' }arx> ")
  })

  it('rejects a glued prompt without a marker, and a marker that predates the setup write', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const glued = (): { viewport: string; waitReason: TerminalWaitReason } => ({ viewport: " ' }arx> ", waitReason: 'inferred_idle' })
    for (const markersBeforeSetup of [0, 1]) {
      const session = scriptedStartupSession([], glued, 20, markersBeforeSetup)
      const backend = new BashTerminalBackend(
        ctx,
        { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
        async () => terminalHandle(),
        () => session,
      )
      await expect(backend.spawn(spec(agent(ctx)))).rejects.toThrow('did not reach readiness before startup timeout')
    }
  })

  it('presses Enter only while the retained output ends at the echoed setup line', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const echo = `PS> ${ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP}`
    const steps: { viewport: string; waitReason: TerminalWaitReason; marker?: boolean }[] = [
      { viewport: echo, waitReason: 'inferred_idle' },
      { viewport: '\n', waitReason: 'inferred_idle' },
      { viewport: 'arx> ', waitReason: 'stdin_read', marker: true },
    ]
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => steps[index] ?? steps[2]!)
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends.map(send => send.submit)).toEqual([true, true, false])
  })

  it.each([
    { label: 'presses Enter on the stalled echo at the minimum read cap', maxReadBytes: MIN_MAX_READ_BYTES, submit: true },
    { label: 'misses the stalled echo when the read cap cuts the setup source', maxReadBytes: Buffer.byteLength(PWSH_PROMPT_SETUP) - 1, submit: false },
  ])('$label', async ({ maxReadBytes, submit }) => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const echo = `PS> ${ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP}`
    const steps: { viewport: string; waitReason: TerminalWaitReason; marker?: boolean }[] = [
      { viewport: echo, waitReason: 'inferred_idle' },
      { viewport: '\narx> ', waitReason: 'stdin_read', marker: true },
    ]
    const sends: TerminalSendRequest[] = []
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh', maxReadBytes },
      async () => terminalHandle(),
      (_terminal, resolved) => scriptedStartupSession(sends, index => steps[index] ?? steps[1]!, 0, 0, { bytes: resolved.maxReadBytes }),
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends.map(send => send.submit)).toEqual([true, submit])
  })

  it('presses no Enter on a stalled echo once a marker has arrived after the setup write', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const echo = `PS> ${ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP}`
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => index > 0
      ? { viewport: '\narx> ', waitReason: 'stdin_read' }
      : { viewport: echo, waitReason: 'inferred_idle', marker: true })
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends.map(send => send.submit)).toEqual([true, false])
  })

  it('stops pressing Enter once a prompt marker has arrived after the setup write', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, index => index > 0
      ? { viewport: 'arx> ', waitReason: 'stdin_read' }
      : { viewport: "PS> function prompt { 'arx> ' }\n", waitReason: 'inferred_idle', marker: true })
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await backend.spawn(spec(agent(ctx)))
    expect(sends).toHaveLength(2)
    expect(sends[1]).toMatchObject({ text: '', submit: false })
  })

  it('bounds the whole pwsh bootstrap, extra Enters included, by the send timeout and writes the setup once', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const echo = `PS> ${ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP}`
    const session = scriptedStartupSession(sends, index => ({ viewport: index === 0 ? echo : '', waitReason: 'inferred_idle' }), 20)
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    await expect(backend.spawn(spec(agent(ctx)))).rejects.toThrow('did not reach readiness before startup timeout')
    expect(sends.length).toBeGreaterThan(1)
    expect(sends.slice(1).every(send => send.text === '' && send.submit)).toBe(true)
  })

  it('reports the marker count and the escaped last 200 UTF-16 code units of output when startup times out', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const output = `${'x'.repeat(250)}\tPS>`
    const session = scriptedStartupSession([], index => ({
      viewport: index === 0 ? output : '', waitReason: 'inferred_idle', marker: index === 0,
    }), 20, 3)
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    const failure = await backend.spawn(spec(agent(ctx))).then(() => undefined, (error: unknown) => error)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe(
      'PTY shell did not reach readiness before startup timeout '
      + `(prompt markers since setup: 1; last output: ${JSON.stringify(output.slice(-200))})`,
    )
    expect((failure as Error).message).toContain('\\tPS>')
  })

  it('rejects a pwsh bootstrap whose shell exits or times out', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sessionFor = (waitReason: TerminalWaitReason): LocalPtySession =>
      scriptedStartupSession([], () => ({ viewport: 'no-prompt', waitReason }))
    const exited = new BashTerminalBackend(ctx, { ...config(), shellDialect: 'pwsh' }, async () => terminalHandle(), () => sessionFor('session_exit'))
    await expect(exited.spawn(spec(agent(ctx)))).rejects.toThrow('PTY shell exited during startup')
    const timedOut = new BashTerminalBackend(ctx, { ...config(), shellDialect: 'pwsh' }, async () => terminalHandle(), () => sessionFor('timeout'))
    await expect(timedOut.spawn(spec(agent(ctx)))).rejects.toThrow(
      'PTY shell did not reach readiness before startup timeout (prompt markers since setup: 0; last output: "no-prompt")',
    )
  })

  it('forwards the spawn signal into the pwsh bootstrap sends', async () => {
    const ctx = new Context()
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/workspace' })
    const sends: TerminalSendRequest[] = []
    const session = scriptedStartupSession(sends, () => ({ viewport: 'arx> ', waitReason: 'stdin_read' }))
    const backend = new BashTerminalBackend(
      ctx,
      { ...config(), shellDialect: 'pwsh', shellPath: 'pwsh' },
      async () => terminalHandle(),
      () => session,
    )
    const signal = new AbortController().signal
    const spawned = await backend.spawn({ ...spec(agent(ctx)), signal })
    expect(spawned.motd).toBe('arx> ')
    expect(sends).toHaveLength(1)
    expect(sends[0]?.signal).toBe(signal)
  })
})

describe('terminal-bash plugin shape', () => {
  it('keeps name, inject, and Config through Loader unwrapExports', () => {
    expect('default' in ptyLocal).toBe(false)
    const loader = Object.create(Loader.prototype) as Loader
    const unwrapped = loader.unwrapExports(ptyLocal) as Record<string, unknown>
    expect(unwrapped.name).toBe('terminal-bash')
    expect(unwrapped.inject).toEqual(['terminals', 'sandboxPolicy', 'subprocess'])
    expect(unwrapped.Config).toBeDefined()
  })

  it('validates config and registers the configured backend', async () => {
    const ctx = new Context()
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    await ctx.plugin(StubSubprocessRuntime)
    const fiber = await ctx.plugin(ptyLocal, config())
    expect(ctx.terminals.listBackends()).toEqual(['shell'])
    await fiber.dispose()
    expect(ctx.terminals.listBackends()).toEqual([])
  })

  it('ignores unrelated session events and mode changes without a live owner', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(EmptySandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    await ctx.plugin(StubSubprocessRuntime)
    await ctx.plugin(ptyLocal, config())

    const session = ctx.sessions.create(SessionId('unowned-mode'))
    expect(() => {
      session.append('turn/start', { turn: 1 })
    }).not.toThrow()
    expect(() => { setSandboxMode(session, 'read-only') }).not.toThrow()
  })

  it('keeps the owner-lifetime sandbox fence after the local provider unloads', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(RecordingSandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    await ctx.plugin(StubSubprocessRuntime)

    const session = ctx.sessions.create(SessionId('mode-owner'))
    const ownerFiber = await ctx.plugin(() => {})
    const owner: Agent = {
      id: session.id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
      status: 'idle',
      ctx: ownerFiber.ctx,
      send: () => {},
      followup: () => {}, steer: () => {}, inject: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(owner)
    const providerFiber = await registerStubLocalBackend(ctx, () => stubLocalSession())
    const created = await ctx.terminals.spawn(owner, { type: 'stub' })

    const unrelated = ctx.sessions.create(SessionId('unrelated-mode'))
    expect(() => { setSandboxMode(unrelated, 'read-only') }).not.toThrow()
    expect(() => {
      session.append('turn/start', { turn: 1 })
    }).not.toThrow()

    expect(() => { setSandboxMode(session, 'danger-full-access') }).not.toThrow()
    await providerFiber.dispose()
    expect(ctx.terminals.listBackends()).toEqual([])
    expect(() => { setSandboxMode(session, 'read-only') }).toThrow(
      'cannot change sandbox mode from "danger-full-access" to "read-only" while persistent terminal sessions are open or being created; wait for creation to settle and close them first',
    )
    expect(session.events.filter(event => event.type === 'sandbox/mode')).toHaveLength(1)

    const replacementFiber = await registerStubLocalBackend(ctx, () => stubLocalSession())
    const second = await ctx.terminals.spawn(owner, { type: 'stub' })
    await replacementFiber.dispose()
    expect(() => { setSandboxMode(session, 'read-only') }).toThrow('open or being created')

    await ctx.terminals.kill(owner, created.sessionId)
    await ctx.terminals.kill(owner, second.sessionId)
    expect(() => { setSandboxMode(session, 'read-only') }).not.toThrow()
    expect(session.events.filter(event => event.type === 'sandbox/mode')).toHaveLength(2)
  })

  it('also fences sandbox-mode changes across unpublished PTY creation', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(TerminalSessionService)
    await ctx.plugin(RecordingSandbox)
    await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access', workspaceRoot: '/tmp' })
    await ctx.plugin(StubSubprocessRuntime)

    const session = ctx.sessions.create(SessionId('pending-mode-owner'))
    const ownerFiber = await ctx.plugin(() => {})
    const owner: Agent = {
      id: session.id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
      status: 'idle',
      ctx: ownerFiber.ctx,
      send: () => {},
      followup: () => {}, steer: () => {}, inject: () => {}, cancel() {},
      runMaintenance: task => task(new AbortController().signal),
      whenIdle: () => Promise.resolve(),
    }
    ctx.agents.register(owner)
    const gate = Promise.withResolvers<undefined>()
    await registerStubLocalBackend(ctx, () => stubLocalSession(() => gate.promise))
    const spawning = ctx.terminals.spawn(owner, { type: 'stub' })

    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(true)
    expect(() => { setSandboxMode(session, 'read-only') }).toThrow('open or being created')
    gate.resolve(undefined)
    const created = await spawning
    await ctx.terminals.kill(owner, created.sessionId)
    expect(ctx.terminals.hasOwnerActivity(owner)).toBe(false)
  })
})
