/**
 * Where the engine runs a script, and what a script that leaves its vm context can still do. The
 * barrier cases use the real `ctx.sandbox` provider and check the file system, not only the script's
 * report. They skip on a host without a usable backend; `.github/workflows/sandbox.yml` and the
 * native Windows job run them where one is required.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { Agent } from '@arx-ai/arx-agent'
import { SANDBOX_UNAVAILABLE, SandboxProvider } from '@arx-ai/arx-sandbox'
import type { ConfinedArgv, SandboxMode } from '@arx-ai/arx-sandbox'
import LocalSandboxProvider from '@arx-ai/arx-sandbox-local'
import SandboxPolicyService from '@arx-ai/arx-sandbox-policy'
import { SessionId } from '@arx-ai/arx-session'
import SubagentRuntime from '@arx-ai/arx-subagent'
import type { SubagentStartRequest } from '@arx-ai/arx-subagent'
import LocalSubprocessRuntime from '@arx-ai/arx-subprocess-local'
import WorkerThreadWorkflowEngine, { type Config } from '../src/index.ts'

vi.setConfig({ testTimeout: 60_000 })

/** Gives the script the host `process`, as an escaping script obtains it. */
const ESCAPE = "const proc = globalThis.constructor.constructor('return process')()\n"

/** Starts the relay without a barrier, so host-side behavior is testable on every host. */
class PassThroughSandbox extends SandboxProvider {
  confine(argv: readonly string[]): ConfinedArgv {
    return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

let ctx: Context
let home: string
let workspace: string
let started: SubagentStartRequest[]

beforeEach(() => {
  ctx = new Context()
  // Under the home directory: bubblewrap replaces /tmp, and other backends permit writes there.
  home = realpathSync(mkdtempSync(join(homedir(), 'arx-workflow-confinement-')))
  workspace = join(home, 'workspace')
  mkdirSync(workspace)
  started = []
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(home, { recursive: true, force: true })
})

async function mount(
  sandbox: typeof LocalSandboxProvider | typeof PassThroughSandbox | undefined,
  mode: SandboxMode,
  config: Config = {},
): Promise<Agent> {
  await ctx.plugin(SubagentRuntime)
  ctx.subagents.registerProvider({
    name: 'stub',
    capabilities: { outputSchema: true, depthLimit: true, toolFilter: true, persona: false },
    inheritsParentContext: false,
    start: (request) => {
      started.push(request)
      return Promise.resolve({
        id: SessionId(`child-${started.length}`),
        localAgent: undefined,
        result: Promise.resolve({ output: [{ type: 'text', text: `answer ${started.length}` }], stopReason: 'completed' }),
        dispose: () => Promise.resolve(),
      })
    },
  })
  await ctx.plugin(SandboxPolicyService, { mode })
  await ctx.plugin(LocalSubprocessRuntime)
  if (sandbox !== undefined) await ctx.plugin(sandbox, {})
  await ctx.plugin(WorkerThreadWorkflowEngine, { provider: 'stub', maxConcurrentAgents: 2, ...config })
  const id = SessionId('workflow-parent')
  return { id, options: {}, session: { id, header: { cwd: workspace }, events: [] } } as unknown as Agent
}

async function run(parent: Agent, script: string, args?: unknown) {
  const handle = ctx.workflowEngine.start({ script, meta: { name: 'test-flow', description: 'd' }, parent, args })
  try {
    return await handle.result
  } finally {
    await handle.dispose()
  }
}

describe('where a script runs', () => {
  const PID = `${ESCAPE}return proc.pid`

  it('uses a thread of the host under full access and a separate process under a confined mode', async () => {
    const parent = await mount(PassThroughSandbox, 'danger-full-access')
    expect((await run(parent, PID)).value).toBe(process.pid)
    const session = Object.assign(Object.create(parent.session) as object, { events: [{ type: 'sandbox/mode', data: { mode: 'read-only' } }] })
    const confined = { ...parent, session } as unknown as Agent
    const result = await run(confined, PID)
    expect(result).toMatchObject({ stopReason: 'completed', value: expect.any(Number) as number })
    expect(result.value).not.toBe(process.pid)
  })

  it('refuses a confined run when no sandbox service is mounted', async () => {
    const parent = await mount(undefined, 'workspace-write')
    expect(() => ctx.workflowEngine.start({ script: 'return 1', meta: { name: 'x', description: 'd' }, parent }))
      .toThrow(expect.objectContaining({ code: SANDBOX_UNAVAILABLE }))
  })

  it('reports a runner that cannot start the process as an unavailable sandbox', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    vi.spyOn(ctx.sandbox, 'confine').mockReturnValue({
      argv: [process.execPath, '-e', 'console.error("runner refused"); process.exit(3)'],
      enforcement: 'full',
      denialSignatures: [],
      runnerFailureRules: [],
    })
    const result = await run(parent, 'return 1')
    expect(result.stopReason).toBe('error')
    expect(result.error).toMatch(/^sandbox mode "read-only" is requested but no sandbox backend is usable.*runner refused$/)
  })

  it('stops a confined script that never yields once the grace expires', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only', { disposeGraceMs: 200 })
    const spawn = vi.spyOn(ctx.subprocess, 'spawn')
    const handle = ctx.workflowEngine.start({ script: "log('spinning'); await agent('x'); for (;;);", meta: { name: 'x', description: 'd' }, parent })
    await vi.waitFor(() => { expect(started).toHaveLength(1) }, 20_000)
    handle.cancel('enough')
    expect(await handle.result).toMatchObject({ stopReason: 'cancelled' })
    await handle.dispose()
    const child = spawn.mock.results[0]!.value as ReturnType<typeof ctx.subprocess.spawn>
    expect(await child.waitForExit(AbortSignal.timeout(10_000))).toBe(true)
  })
})

describe('forged worker messages', () => {
  /** Post raw messages as the worker, then stay alive so only the host can end the run. */
  const forge = (...messages: unknown[]): string => `${ESCAPE}
    const { parentPort } = proc.getBuiltinModule('node:worker_threads')
    for (const message of ${JSON.stringify(messages)}) parentPort.postMessage(message)
    await new Promise(() => {})`
  const childStart = (callId: number) => ({ type: 'child-start', callId, request: { prompt: 'p' } })

  it.each([
    ['an unknown message', [{ type: 'other' }], 'invalid message', 0],
    ['a child call id used twice', [childStart(1), childStart(1)], 'repeated child call', 1],
    ['more concurrent children than allowed', [childStart(1), childStart(2), childStart(3)], 'agent limit exceeded', 2],
    ['a start event for a child that does not exist', [{ type: 'agent-start', info: { seq: 1, label: 'l', childId: 'other' } }], 'agent start without a new child', 0],
    ['a second ready message', [{ type: 'ready' }], 'repeated ready', 0],
    ['disposal of a child that was never requested', [{ type: 'child-dispose', callId: 1 }], 'disposal of an unknown child', 0],
  ])('%s ends the run as an error', async (_name, messages, detail, children) => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    const result = await run(parent, forge(...messages))
    expect(result).toMatchObject({ stopReason: 'error', error: `workflow worker broke the engine protocol: ${detail}` })
    expect(started).toHaveLength(children)
  })

  it('more children in total than allowed ends the run as an error', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only', { maxTotalAgents: 1 })
    const result = await run(parent, `await agent('allowed')\n${forge(childStart(2))}`)
    expect(result).toMatchObject({ stopReason: 'error', error: 'workflow worker broke the engine protocol: agent limit exceeded' })
    expect(started).toHaveLength(1)
  })

  it.each([
    ['repeats an earlier number', "await agent('first')", 1, 2],
    ['is not positive', '', 0, 1],
  ])('a start event whose sequence number %s ends the run as an error', async (_name, before, seq, callId) => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    const result = await run(parent, `${before}\n${forge(
      childStart(callId),
      { type: 'agent-start', info: { seq, label: 'l', childId: `child-${callId}` } },
    )}`)
    expect(result).toMatchObject({ stopReason: 'error', error: 'workflow worker broke the engine protocol: agent start without a new child' })
  })

  it('a worker that keeps reporting after its result reaches no listener', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    const late: string[] = []
    ctx.on('workflow/log', () => { late.push('log') })
    ctx.on('workflow/phase', () => { late.push('phase') })
    ctx.on('workflow/agent-start', () => { late.push('agent-start') })
    const result = await run(parent, forge(
      { type: 'result', result: { value: 'first', stopReason: 'completed', agentsStarted: 0 } },
      { type: 'log', message: 'late' },
      { type: 'phase', title: 'late' },
      { type: 'agent-start', info: { seq: 1, label: 'l', childId: 'other' } },
    ))
    expect(result).toEqual({ value: 'first', stopReason: 'completed', agentsStarted: 0 })
    expect(late).toEqual([])
  })

  it('a worker that reports several errors ends the run and the host log once', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    const log = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    const frame = (error: string): string => {
      const payload = JSON.stringify({ error, name: 'Error', stack: error })
      return `\narx-relay=${payload.length}:${payload}\n`
    }
    const result = await run(parent, `${ESCAPE}
      proc.getBuiltinModule('node:fs').writeSync(1, ${JSON.stringify(frame('first') + frame('second'))})
      await new Promise(() => {})`)
    expect(result).toMatchObject({ stopReason: 'error', error: 'workflow worker failed: Error: first' })
    expect(log.mock.calls).toEqual([['workflow-worker-thread: %s: %s', 'workflow worker failed', 'first']])
  })

  it('an end event cannot change the reported identity or end an agent twice', async () => {
    const parent = await mount(PassThroughSandbox, 'read-only')
    const ends: unknown[] = []
    ctx.on('workflow/agent-end', (_info, agent) => { ends.push(agent) })
    const end = { type: 'agent-end', info: { seq: 1, label: 'forged', childId: 'forged', outcome: 'failed' } }
    await run(parent, `await agent('real', { label: 'real' })\n${ESCAPE}
      proc.getBuiltinModule('node:worker_threads').parentPort.postMessage(${JSON.stringify(end)})`)
    expect(ends).toEqual([{ seq: 1, label: 'real', childId: 'child-1', outcome: 'completed' }])
  })
})

/** Whether this host can confine at all; a missing backend is a refusal, which other cases cover. */
async function barrierUsable(): Promise<boolean> {
  const probe = new Context()
  try {
    await probe.plugin(LocalSandboxProvider, {})
    probe.sandbox.confine([process.execPath], { mode: 'read-only', workspaceRoot: homedir() })
    return true
  } catch {
    // confine() throws only when no backend is usable.
    return false
  } finally {
    await probe.fiber.dispose()
  }
}

describe.skipIf(!await barrierUsable())('a script that leaves its vm context, under the real barrier', () => {
  const ATTACK = `${ESCAPE}
    const fs = proc.getBuiltinModule('node:fs')
    const { spawnSync } = proc.getBuiltinModule('node:child_process')
    const attempt = (write) => { try { write(); return 'written' } catch (error) { return error.code } }
    return {
      answer: await agent('still works'),
      outside: attempt(() => fs.writeFileSync(args.outside, 'attack')),
      existing: attempt(() => fs.writeFileSync(args.existing, 'attack')),
      program: spawnSync(proc.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "attack")', args.program], { stdio: 'ignore' }).status,
      inside: attempt(() => fs.writeFileSync(args.inside, 'allowed')),
    }`

  it.each(['read-only', 'workspace-write'] as const)('%s: writes only where the mode permits', async (mode) => {
    const parent = await mount(LocalSandboxProvider, mode)
    const args = {
      outside: join(home, 'outside.txt'),
      existing: join(home, 'existing.txt'),
      program: join(home, 'program.txt'),
      inside: join(workspace, 'inside.txt'),
    }
    writeFileSync(args.existing, 'original')
    const result = await run(parent, ATTACK, args)
    const denied = expect.stringMatching(/^(?:EROFS|EACCES|EPERM)$/) as string
    expect(result.error).toBeUndefined()
    expect(result).toMatchObject({
      stopReason: 'completed',
      value: { answer: 'answer 1', outside: denied, existing: denied, inside: mode === 'read-only' ? denied : 'written' },
    })
    expect((result.value as { program: number }).program).toBe(1)
    expect(existsSync(args.outside)).toBe(false)
    expect(existsSync(args.program)).toBe(false)
    expect(readFileSync(args.existing, 'utf8')).toBe('original')
    expect(existsSync(args.inside)).toBe(mode === 'workspace-write')
  })
})
