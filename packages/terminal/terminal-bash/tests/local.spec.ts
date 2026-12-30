import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { Session, SessionId } from '@arx-ai/arx-session'
import AgentRegistry, { Inbox } from '@arx-ai/arx-agent'
import type { Agent } from '@arx-ai/arx-agent'
import TerminalSessionService from '@arx-ai/arx-terminal'
import type { TerminalSendOperation } from '@arx-ai/arx-terminal'
import SandboxProvider from '@arx-ai/arx-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@arx-ai/arx-sandbox'
import SandboxPolicyService from '@arx-ai/arx-sandbox-policy'
import LocalSubprocessRuntime from '@arx-ai/arx-subprocess-local'
import { resolvePwshPath } from '@arx-ai/arx-pwsh-local/src/resolve.ts'
import * as ptyLocal from '@arx-ai/arx-terminal-bash'
import { PWSH_PROMPT_SETUP, PWSH_READLINE_SETUP } from '@arx-ai/arx-terminal-bash'
import { ENCODING_PREAMBLE } from '@arx-ai/arx-pwsh-local'

const roots: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

class PassthroughSandbox extends SandboxProvider {
  calls: { argv: readonly string[]; policy: SandboxPolicy }[] = []

  confine(argv: readonly string[], policy: SandboxPolicy): ConfinedArgv {
    this.calls.push({ argv, policy })
    return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

function stubAgent(ctx: Context, rawId: string): Agent {
  const id = SessionId(rawId)
  const scope = ctx.plugin(() => {})
  const session = Session.create(id)
  return {
    id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: scope.ctx,
    send: () => {},
    followup: () => {}, steer: () => {}, inject: () => {}, cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

async function harness(
  mode: 'danger-full-access' | 'workspace-write',
  timing: { idleSilenceMs?: number; handoffGraceMs?: number; timeoutMs?: number } = {},
  dialect: 'bash' | 'pwsh' = 'bash',
  overrides: { shellPath?: string; shellArgs?: string[]; cols?: number } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'arx-pty-local-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(TerminalSessionService)
  await ctx.plugin(PassthroughSandbox)
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: root })
  await ctx.plugin(LocalSubprocessRuntime)
  const fiber = await ctx.plugin(ptyLocal, {
    shellDialect: dialect,
    ...overrides,
    pollIntervalMs: 10,
    exactProbeAfterMs: 20,
    idleSilenceMs: timing.idleSilenceMs ?? 250,
    handoffGraceMs: timing.handoffGraceMs ?? 250,
    timeoutMs: timing.timeoutMs ?? 2_000,
    disposeGraceMs: 500,
    scrollbackLines: 100,
    scrollbackMaxBytes: 32_768,
    maxReadBytes: 16_384,
  })
  const agent = stubAgent(ctx, `agent-${mode}`)
  ctx.agents.register(agent)
  return { ctx, root, agent, fiber, sandbox: ctx.sandbox as PassthroughSandbox }
}

// TerminalSendOperation.append drops output once the operation settles, so this only
// observes a marker the child prints while `operation` is still active. A caller
// whose child is slow to print must raise the harness `timing` bounds too;
// extending this deadline alone cannot recover output the operation never collected.
/**
 * Poll the session's retained scrollback until it holds `expected`. Unlike the
 * viewport, the scrollback is non-consuming and survives a send that settled on
 * the silence bound before the shell spoke, which is what a loaded runner does.
 */
async function waitForScrollback(
  read: () => string,
  expected: string | RegExp,
  timeoutMs = 10_000,
): Promise<string> {
  const holds = (text: string): boolean => typeof expected === 'string' ? text.includes(expected) : expected.test(text)
  const deadline = Date.now() + timeoutMs
  let text = read()
  while (!holds(text) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
    text = read()
  }
  if (typeof expected === 'string') expect(text).toContain(expected)
  else expect(text).toMatch(expected)
  return text
}

async function waitForOutput(operation: TerminalSendOperation, expected: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let output = ''
  while (!output.includes(expected) && Date.now() < deadline) {
    output += operation.readOutput().delta
    if (!output.includes(expected)) await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(output).toContain(expected)
}

// A send the test interrupts settles when bash returns to its prompt, so the
// kernel may publish the foreground handoff on either side of the silence
// bound. `handoffGraceMs` widens the window that wins the exact attribution but
// cannot remove the race on a loaded host, so these settles assert that the
// session became usable again, not which readiness tier observed it.
function expectReadyForNextSend(waitReason: string): void {
  expect(['stdin_read', 'inferred_idle']).toContain(waitReason)
}

function processIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (_missingProcess) {
    return false
  }
  if (process.platform !== 'linux') return true
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(/\s+/, 1)[0]
    return !/^[ZXx]$/.test(state ?? '')
  } catch (_unreadableProcEntry) {
    return false
  }
}

// The real-shell suite drives a POSIX bash over the actual node-pty terminal;
// Windows has no bash, and its pwsh counterpart lives in the describe below.
describe.skipIf(process.platform === 'win32')('terminal-bash real shell', () => {
  it('persists cwd and environment across sends, scrubs secrets, and closes', async () => {
    const previous = process.env.ARX_TEST_SECRET
    process.env.ARX_TEST_SECRET = 'must-not-leak'
    try {
      const { ctx, root, agent } = await harness('danger-full-access')
      const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
      expect(created.motd).toContain('arx> ')

      const first = ctx.terminals.startSend(agent, created.sessionId, { text: 'export KEEP=ok; cd /', submit: true })
      expect((await first.done).waitReason).toBe('stdin_read')
      const second = ctx.terminals.startSend(agent, created.sessionId, { text: 'printf "cwd=%s keep=%s secret=%s\\n" "$PWD" "$KEEP" "${ARX_TEST_SECRET-unset}"', submit: true })
      expect((await second.done).viewport).toContain('cwd=/ keep=ok secret=unset')

      expect(ctx.terminals.read(agent, created.sessionId, { offset: 0, count: 20 }).text).toContain('cwd=/ keep=ok secret=unset')
      expect(await ctx.terminals.kill(agent, created.sessionId)).toBe(true)
      expect(ctx.terminals.list(agent)).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.ARX_TEST_SECRET
      else process.env.ARX_TEST_SECRET = previous
    }
  }, 10_000)

  it('restores the controlled prompt after an in-shell PS1 override', async () => {
    // The silence tier is pushed beyond every assertion below, so each settle
    // proves prompt-based readiness survives the override rather than the
    // inferred_idle fallback absorbing a broken prompt.
    const { ctx, agent } = await harness('danger-full-access', {
      idleSilenceMs: 5_000,
      timeoutMs: 8_000,
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell' })

    const override = ctx.terminals.startSend(agent, created.sessionId, { text: 'PS1=broken-prompt', submit: true })
    expect((await override.done).waitReason).toBe('stdin_read')

    const after = ctx.terminals.startSend(agent, created.sessionId, { text: 'printf "healed=[%s]\\n" "$PS1"', submit: true })
    const result = await after.done
    expect(result.waitReason).toBe('stdin_read')
    expect(result.viewport).toContain('healed=[arx> ]')
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('wraps the exact shell argv under confined policy and unregisters on reload', async () => {
    const { ctx, root, agent, fiber, sandbox } = await harness('workspace-write')
    const created = await ctx.terminals.spawn(agent, { type: 'shell' })
    expect(sandbox.calls).toEqual([{
      argv: ['/bin/bash', '--noprofile', '--norc', '-i'],
      policy: { mode: 'workspace-write', workspaceRoot: realpathSync.native(root), sessionId: 'agent-workspace-write' },
    }])
    await fiber.dispose()
    expect(ctx.terminals.listBackends()).toEqual([])
    expect(ctx.terminals.list(agent)).toHaveLength(1)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 10_000)

  // The send after an interrupt may settle on silence before bash prints its
  // delayed post-SIGINT prompt and runs the queued line (issue #240), so the
  // child pid is read from the retained scrollback, not the send's viewport.
  // The delay is whole seconds because macOS bash 3.2 rejects a fractional `read -t`.
  async function signalThenKillBackgroundDescendant(postInterruptPromptDelaySeconds?: number): Promise<void> {
    // The delay outlasts two silence bounds, so a send that settled on silence
    // instead of the post-signal prompt would miss the line's output; the
    // silence bound still leaves room for a loaded host's echo.
    const { ctx, root, agent } = await harness('danger-full-access', postInterruptPromptDelaySeconds === undefined
      ? {}
      : { idleSilenceMs: 1_000, timeoutMs: 8_000 })
    const created = await ctx.terminals.spawn(agent, { type: 'shell' })
    if (postInterruptPromptDelaySeconds !== undefined) {
      // A builtin read on an idle FIFO delays the prompt after an interrupted
      // command (status 130) without starting a foreground child, so bash keeps
      // the terminal foreground.
      const fifo = join(root, 'prompt-delay.fifo')
      await ctx.terminals.startSend(agent, created.sessionId, {
        text: `mkfifo "${fifo}"; exec 9<>"${fifo}"; PROMPT_COMMAND='status=$?; if [ "$status" = 130 ]; then read -t ${postInterruptPromptDelaySeconds} -u 9; fi; (exit $status); '"$PROMPT_COMMAND"`,
        submit: true,
      }).done
    }

    const foreground = ctx.terminals.startSend(agent, created.sessionId, { text: 'sleep 60', submit: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect((await ctx.terminals.signal(agent, created.sessionId, 'SIGINT')).delivered).toBe(true)
    expectReadyForNextSend((await foreground.done).waitReason)

    const background = await ctx.terminals.startSend(agent, created.sessionId, {
      text: 'sh -c \'trap "" TERM; sleep 60\' & echo CHILD=$!',
      submit: true,
    }).done
    const childLine = /CHILD=(\d+)\r?\n/
    // After a delayed post-signal prompt the send still owns its line's output.
    if (postInterruptPromptDelaySeconds !== undefined) expect(background.viewport).toMatch(childLine)
    const scrollback = await waitForScrollback(
      () => ctx.terminals.read(agent, created.sessionId, { offset: 0, count: 100 }).text,
      childLine,
      5_000,
    )
    const pid = Number(childLine.exec(scrollback)?.[1])
    try {
      expect(() => process.kill(pid, 0)).not.toThrow()
      await ctx.terminals.kill(agent, created.sessionId)
      expect(() => process.kill(pid, 0)).toThrow()
    } catch (error: unknown) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch (_alreadyReaped) {
        // The child may already be gone; the original assertion failure is rethrown below.
      }
      throw error
    }
  }

  it('signals a foreground command and kills a TERM-ignoring background descendant', async () => {
    await signalThenKillBackgroundDescendant()
  }, 10_000)

  it('collects the background descendant pid when the post-SIGINT prompt arrives late', async () => {
    await signalThenKillBackgroundDescendant(3)
  }, 20_000)

  it('quiesces a disowned same-session descendant after the shell exits naturally', async () => {
    const { ctx, root, agent } = await harness('danger-full-access')
    const created = await ctx.terminals.spawn(agent, { type: 'shell' })
    const pidFile = join(root, 'disowned.pid')
    let pid: number | undefined
    try {
      const background = ctx.terminals.startSend(agent, created.sessionId, {
        text: `sh -c 'trap "" TERM; printf "%s" "$$" > "$1"; sleep 60' arx "${pidFile}" & disown`,
        submit: true,
      })
      await background.done
      const pidDeadline = Date.now() + 2_000
      let childPid = 0
      while (childPid === 0 && Date.now() < pidDeadline) {
        if (existsSync(pidFile)) childPid = Number(readFileSync(pidFile, 'utf8'))
        if (childPid > 0) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(existsSync(pidFile), ctx.terminals.read(agent, created.sessionId, { offset: 0, count: 100 }).text).toBe(true)
      expect(childPid).toBeGreaterThan(0)
      pid = childPid
      expect(() => process.kill(childPid, 0)).not.toThrow()
      await ctx.terminals.startSend(agent, created.sessionId, { text: 'exit', submit: true }).done
      const deadline = Date.now() + 2_000
      while (ctx.terminals.list(agent)[0]?.status.kind !== 'exited' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      expect(ctx.terminals.list(agent)[0]?.status.kind).toBe('exited')
      await ctx.terminals.kill(agent, created.sessionId)
      expect(processIsRunning(childPid)).toBe(false)
    } finally {
      if (pid !== undefined) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch (_alreadyReaped) {
          // Product cleanup is the expected path; this only contains a failed regression.
        }
      }
    }
  }, 10_000)

  it('cancels a slow-starting raw-mode foreground process with a real SIGINT', async () => {
    const { ctx, agent } = await harness('danger-full-access', {
      idleSilenceMs: 10_000,
      timeoutMs: 15_000,
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell' })
    const controller = new AbortController()
    const ready = 'RAW_READY'
    // Delay readiness beyond the shared harness's short send bound so this
    // process test owns enough slack for loaded macOS startup and shell echo.
    // The interactive shell echoes the command, so only child output may contain the readiness marker.
    const command = 'python3 -c \'import signal,sys,termios,time; signal.signal(signal.SIGINT, lambda *_: (print("SIGINT_SEEN", flush=True), sys.exit(0))); attrs=termios.tcgetattr(0); attrs[3] &= ~termios.ISIG; termios.tcsetattr(0, termios.TCSANOW, attrs); time.sleep(2.1); print("RAW_" + "READY", flush=True); time.sleep(60)\''
    expect(command).not.toContain(ready)
    const foreground = ctx.terminals.startSend(agent, created.sessionId, {
      text: command,
      submit: true,
      signal: controller.signal,
    })
    await waitForOutput(foreground, ready, 15_000)
    controller.abort()
    const result = await foreground.done
    expectReadyForNextSend(result.waitReason)
    const afterReady = 'AFTER_SIGINT'
    const afterCommand = 'printf "AFTER_%s\\n" SIGINT'
    expect(afterCommand).not.toContain(afterReady)
    const after = ctx.terminals.startSend(agent, created.sessionId, {
      text: afterCommand,
      submit: true,
    })
    await waitForOutput(after, afterReady, 15_000)
    expectReadyForNextSend((await after.done).waitReason)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 35_000)
})

/** A marker prompt printed right after the echo with no line break, which only the marker proof accepts. */
const GLUED_MARKER_PROMPT = " ' }\x1b]133;D;0\x07arx> "
/** The controlled prompt from a terminal that drops the marker, on its own CR LF row. */
const MARKERLESS_LINE_PROMPT = " ' }\r\narx> "

/**
 * Source of a pwsh stand-in that reproduces PSReadLine stalling mid-redraw: it
 * echoes the submitted setup line only up to the quoted prompt literal inside
 * the prompt function, stays silent past the readiness silence bound, then
 * writes `after` when it is not null. With `wrap`, the echo also crosses a
 * terminal row exactly between the quote and the prompt text: the stand-in
 * writes `wrap` there when the PTY width puts the row break at that column,
 * and refuses to echo at all otherwise, so the case cannot pass on an
 * unforced width.
 */
function stalledEchoShell(after: string | null, wrap?: string): string {
  return `
if (process.stdin.isTTY) process.stdin.setRawMode(true)
const prompt = 'PS> '
const wrap = ${JSON.stringify(wrap ?? null)}
const after = ${JSON.stringify(after)}
process.stdout.write(prompt)
let input = ''
let echoed = false
process.stdin.on('data', (chunk) => {
  input += chunk.toString('utf8')
  const at = input.indexOf("'arx>")
  if (echoed || at < 0) return
  echoed = true
  let echo = input.slice(0, at + 5)
  if (wrap !== null) {
    const cut = process.stdout.columns - prompt.length
    if (cut !== at + 1) return
    echo = echo.slice(0, cut) + wrap + echo.slice(cut)
  }
  process.stdout.write(echo)
  if (after !== null) setTimeout(() => { process.stdout.write(after) }, 1_000)
})
setInterval(() => {}, 1 << 30)
`
}

/**
 * Source of a pwsh stand-in that echoes the submitted setup line and runs it
 * on Enter number `runsOnEnter`. It models accepting a line as writing a
 * line break, which is inferred for pwsh rather than measured, so a setup
 * accepted on its own Enter is followed by one at once, while a setup left
 * for the second Enter stays an echo with nothing after it, as real pwsh on
 * Linux was measured to do. The run prints the marker prompt `runDelayMs`
 * after the accepting Enter; every later Enter prints an empty prompt line,
 * after the run's prompt when it arrives before the run ends.
 * The PTY line discipline turns an Enter written before the stand-in switches
 * to raw mode into a line feed, so a line feed also counts as Enter.
 */
function enterCountingShell(runsOnEnter: 1 | 2, runDelayMs: number): string {
  return `
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdout.write('PS> ')
const runsOnEnter = ${runsOnEnter}
const prompt = '\\x1b]133;D;0\\x07arx> '
let input = ''
let enters = 0
let ran = false
let pending = 0
process.stdin.on('data', (chunk) => {
  input += chunk.toString('utf8')
  for (let at = input.search(/[\\r\\n]/); at >= 0; at = input.search(/[\\r\\n]/)) {
    const line = input.slice(0, at)
    input = input.slice(at + 1)
    enters += 1
    if (enters === 1) process.stdout.write(line)
    if (enters === runsOnEnter) {
      process.stdout.write('\\r\\n')
      setTimeout(() => {
        ran = true
        process.stdout.write(prompt + ('\\r\\n' + prompt).repeat(pending))
      }, ${runDelayMs})
    } else if (enters > runsOnEnter) {
      if (ran) process.stdout.write('\\r\\n' + prompt)
      else pending += 1
    }
  }
})
setInterval(() => {}, 1 << 30)
`
}

describe('terminal-bash pwsh startup readiness', () => {
  const timing = { idleSilenceMs: 300, handoffGraceMs: 300, timeoutMs: 8_000 }
  const setup = ENCODING_PREAMBLE + PWSH_READLINE_SETUP + PWSH_PROMPT_SETUP
  const cutBeforePromptText = 'PS> '.length + setup.indexOf("'arx>") + 1

  it('presses Enter again when the shell echoes the setup line without running it', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', enterCountingShell(2, 0)],
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/arx> $/)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('presses no extra Enter while an accepted setup line is still running', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', enterCountingShell(1, 1_000)],
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/arx> $/)
    // An extra Enter would have printed an empty prompt line after the run's prompt.
    const scrollback = ctx.terminals.read(agent, created.sessionId, { offset: 0, count: 20 }).text
    expect(scrollback.match(/(?:^|\n)arx> /g)).toHaveLength(1)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('waits past an echo stalled at the prompt text for the marker prompt glued to the echo', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', stalledEchoShell(GLUED_MARKER_PROMPT)],
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/arx> $/)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('waits for the marker prompt when a cursor-positioned row break falls right before the prompt text', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      // The echo in a failed CI motd spans several 160-column rows per copy
      // and holds no CR or LF, so the row change came from cursor movement or
      // from the terminal's autowrap; the evidence does not tell which. This
      // case models the cursor movement.
      shellArgs: ['-e', stalledEchoShell(GLUED_MARKER_PROMPT, '\x1b[2;1H')],
      cols: cutBeforePromptText,
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/arx> $/)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('waits for the marker prompt when a CR LF row break leaves the prompt text on its own line', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', stalledEchoShell(GLUED_MARKER_PROMPT, '\r\n')],
      cols: cutBeforePromptText,
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/arx> $/)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)

  it('rejects an echo cut by a CR LF row break before the prompt text when no prompt follows', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', { ...timing, timeoutMs: 2_000 }, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', stalledEchoShell(null, '\r\n')],
      cols: cutBeforePromptText,
    })
    await expect(ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root }))
      .rejects.toThrow('did not reach readiness before startup timeout')
  }, 20_000)

  it('accepts a marker-less prompt on its own line after the stalled echo', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', timing, 'pwsh', {
      shellPath: process.execPath,
      shellArgs: ['-e', stalledEchoShell(MARKERLESS_LINE_PROMPT)],
    })
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    expect(created.motd).toMatch(/\narx> $/)
    await ctx.terminals.kill(agent, created.sessionId)
  }, 20_000)
})

const hasPwsh = spawnSync(
  resolvePwshPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'],
  { encoding: 'utf8' },
).status === 0

describe.skipIf(!hasPwsh)('terminal-bash pwsh real shell', () => {
  it('bootstraps a persistent pwsh, persists state, and scrubs secrets', async () => {
    const previous = process.env.ARX_TEST_SECRET
    process.env.ARX_TEST_SECRET = 'must-not-leak'
    try {
      const { ctx, root, agent } = await harness('danger-full-access', {
        idleSilenceMs: 300,
        handoffGraceMs: 300,
        timeoutMs: 8_000,
      }, 'pwsh')
      const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
      expect(created.motd).toContain('arx> ')

      const first = ctx.terminals.startSend(agent, created.sessionId, {
        text: '$env:KEEP = "ok"; Set-Location /',
        submit: true,
      })
      // Either readiness tier proves the shell took the send: a loaded runner
      // can miss the foreground handoff inside the 300 ms silence bound, and
      // this case is about bootstrap, persistence, and the secret scrub.
      expectReadyForNextSend((await first.done).waitReason)
      const second = ctx.terminals.startSend(agent, created.sessionId, {
        text: 'Write-Output "keep=$env:KEEP secret=$env:ARX_TEST_SECRET"',
        submit: true,
      })
      await second.done
      const scrollback = await waitForScrollback(
        () => ctx.terminals.read(agent, created.sessionId, { offset: 0, count: 40 }).text,
        'keep=ok',
      )
      expect(scrollback).toContain('secret=')
      expect(scrollback).not.toContain('must-not-leak')
      expect(await ctx.terminals.kill(agent, created.sessionId)).toBe(true)
      expect(ctx.terminals.list(agent)).toEqual([])
    } finally {
      if (previous === undefined) delete process.env.ARX_TEST_SECRET
      else process.env.ARX_TEST_SECRET = previous
    }
  }, 30_000)

  it('pins UTF-8 output encoding so non-ASCII output survives the byte decode', async () => {
    const { ctx, root, agent } = await harness('danger-full-access', {
      idleSilenceMs: 300,
      handoffGraceMs: 300,
      timeoutMs: 8_000,
    }, 'pwsh')
    const created = await ctx.terminals.spawn(agent, { type: 'shell', name: 'main', cwd: root })
    // The bootstrap itself must have pinned both encodings: the session byte
    // decode is UTF-8, so an un-pinned console writing its host code page
    // garbles every non-ASCII byte that follows.
    const pinned = ctx.terminals.startSend(agent, created.sessionId, {
      text: '"console=" + [Console]::OutputEncoding.WebName + " out=" + $OutputEncoding.WebName',
      submit: true,
    })
    const pinnedResult = await pinned.done
    expect(pinnedResult.viewport).toContain('console=utf-8 out=utf-8')
    // Char codes keep the submitted line ASCII-only, so the assertion is a
    // pure output-decode check.
    const sent = ctx.terminals.startSend(agent, created.sessionId, {
      text: "[Console]::Write([char]0x20AC + [char]0x20AC + ' encoding-ok')",
      submit: true,
    })
    const result = await sent.done
    expect(result.viewport).toContain('€€ encoding-ok')
    await ctx.terminals.kill(agent, created.sessionId)
  }, 30_000)

  it('disables history saving when PSReadLine has no -PredictionSource', () => {
    // Stands in for the PSReadLine 2.0.0 that ships with Windows PowerShell 5.1.
    const oldModule = 'New-Module PSReadLine { function Set-PSReadLineOption { [CmdletBinding()] param([string]$HistorySaveStyle) '
      + '"style=$HistorySaveStyle" } } | Import-Module; '
    const result = spawnSync(
      resolvePwshPath(),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', oldModule + PWSH_READLINE_SETUP + "'done'"],
      { encoding: 'utf8' },
    )
    expect(result.stderr).toBe('')
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(['style=SaveNothing', 'done'])
  }, 30_000)
})
