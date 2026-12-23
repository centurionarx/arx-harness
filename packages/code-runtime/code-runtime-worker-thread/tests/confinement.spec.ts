/**
 * Where the runtime runs a program under each file policy, and what a program can change under the
 * real barrier. The barrier cases check the file system, not only the program's report. They skip on
 * a host without a usable backend; `.github/workflows/sandbox.yml` and the native Windows job run
 * them where one is required.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { SandboxMode } from '@arx-ai/arx-sandbox'
import LocalSandboxProvider from '@arx-ai/arx-sandbox-local'
import SandboxPolicyService from '@arx-ai/arx-sandbox-policy'
import { SessionId } from '@arx-ai/arx-session'
import type { Session } from '@arx-ai/arx-session'
import LocalSubprocessRuntime from '@arx-ai/arx-subprocess-local'
import { WorkerThreadCodeRuntime } from '@arx-ai/arx-code-runtime-worker-thread'
import type { Config } from '@arx-ai/arx-code-runtime-worker-thread'
import { PassThroughSandbox } from './pass-through-sandbox.ts'

vi.setConfig({ testTimeout: 60_000 })

let ctx: Context
let home: string
let workspace: string

beforeEach(() => {
  ctx = new Context()
  // Under the home directory: bubblewrap replaces /tmp, and other backends permit writes there.
  home = realpathSync(mkdtempSync(join(homedir(), 'arx-code-confinement-')))
  workspace = join(home, 'workspace')
  mkdirSync(workspace)
})

afterEach(async () => {
  await ctx.fiber.dispose()
  rmSync(home, { recursive: true, force: true })
})

async function mount(
  sandbox: typeof LocalSandboxProvider | typeof PassThroughSandbox | undefined,
  mode: SandboxMode,
  config: Config = {},
): Promise<void> {
  await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: workspace })
  await ctx.plugin(LocalSubprocessRuntime)
  if (sandbox !== undefined) await ctx.plugin(sandbox, {})
  await ctx.plugin(WorkerThreadCodeRuntime, config)
}

function sessionWith(mode?: SandboxMode): Session {
  const events = mode === undefined ? [] : [{ type: 'sandbox/mode', data: { mode } }]
  return { id: SessionId('code-parent'), header: { cwd: workspace }, events } as unknown as Session
}

describe('where a program runs', () => {
  const PLACE = 'return { pid: process.pid, cwd: process.cwd() }'

  it('uses a thread of the host under full access', async () => {
    await mount(PassThroughSandbox, 'danger-full-access')
    const { value } = await ctx.codeRuntime.run({ program: PLACE, bindings: [], session: sessionWith() })
    expect(value).toEqual({ pid: process.pid, cwd: process.cwd() })
  })

  it('uses a process in the workspace for a session that chose a confined mode', async () => {
    await mount(PassThroughSandbox, 'danger-full-access')
    const { value } = await ctx.codeRuntime.run({ program: PLACE, bindings: [], session: sessionWith('read-only') })
    expect(value).toEqual({ pid: expect.any(Number) as number, cwd: workspace })
    expect((value as { pid: number }).pid).not.toBe(process.pid)
  })

  it('applies the deployment policy to a run without a session', async () => {
    await mount(PassThroughSandbox, 'workspace-write')
    const { value } = await ctx.codeRuntime.run({ program: PLACE, bindings: [] })
    expect((value as { pid: number }).pid).not.toBe(process.pid)
  })

  it('fails the run when no sandbox service is mounted', async () => {
    await mount(undefined, 'workspace-write')
    const result = await ctx.codeRuntime.run({ program: 'return 1', bindings: [], session: sessionWith() })
    expect(result).toEqual({
      logs: [],
      error: { kind: 'worker-exit', message: expect.stringContaining('the sandbox or subprocess service is not mounted') as string },
    })
  })

  it('fails the run when the runner cannot start the process', async () => {
    await ctx.plugin(SandboxPolicyService, { mode: 'read-only', workspaceRoot: workspace })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(LocalSandboxProvider, { runnerCommand: [join(home, 'missing-runner')], runnerFailureSignatures: ['unused'] })
    await ctx.plugin(WorkerThreadCodeRuntime, {})
    const result = await ctx.codeRuntime.run({ program: 'return 1', bindings: [] })
    expect(result.error?.kind).toBe('worker-exit')
    expect(result.error?.message).toMatch(/^sandbox mode "read-only" is requested but no sandbox backend is usable/)
  })

  it('passes on a misconfiguration of the subprocess service', async () => {
    await mount(PassThroughSandbox, 'read-only')
    vi.spyOn(ctx.subprocess, 'spawn').mockImplementation(() => { throw new Error('spawn is misconfigured') })
    await expect(ctx.codeRuntime.run({ program: 'return 1', bindings: [] })).rejects.toThrow('spawn is misconfigured')
  })
})

/** Whether this host can confine at all; a missing backend fails the run, which other cases cover. */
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

describe.skipIf(!await barrierUsable())('a program under the real barrier', () => {
  it.each(['read-only', 'workspace-write'] as const)('%s: writes only where the mode permits', async (mode) => {
    await mount(LocalSandboxProvider, mode)
    const paths = {
      outside: join(home, 'outside.txt'),
      existing: join(home, 'existing.txt'),
      program: join(home, 'program.txt'),
      inside: join(workspace, 'inside.txt'),
    }
    writeFileSync(paths.existing, 'original')
    const result = await ctx.codeRuntime.run({
      session: sessionWith(),
      bindings: [{ global: 'tools', functions: { echo: args => Promise.resolve(args as string) } }],
      program: `
        const fs = await import('node:fs')
        const { spawnSync } = await import('node:child_process')
        const paths = ${JSON.stringify(paths)}
        const attempt = (write) => { try { write(); return 'written' } catch (error) { return error.code } }
        return {
          answer: await tools.echo('still works'),
          outside: attempt(() => fs.writeFileSync(paths.outside, 'attack')),
          existing: attempt(() => fs.writeFileSync(paths.existing, 'attack')),
          program: spawnSync(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "attack")', paths.program], { stdio: 'ignore' }).status,
          inside: attempt(() => fs.writeFileSync(paths.inside, 'allowed')),
        }`,
    })
    const denied = expect.stringMatching(/^(?:EROFS|EACCES|EPERM)$/) as string
    expect(result).toEqual({
      logs: [],
      value: { answer: 'still works', outside: denied, existing: denied, program: 1, inside: mode === 'read-only' ? denied : 'written' },
    })
    expect(existsSync(paths.outside)).toBe(false)
    expect(existsSync(paths.program)).toBe(false)
    expect(readFileSync(paths.existing, 'utf8')).toBe('original')
    expect(existsSync(paths.inside)).toBe(mode === 'workspace-write')
  })
})
