import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {} from '@arx-ai/arx-agent-presets'
import { SessionId } from '@arx-ai/arx-session'
import type {} from '@arx-ai/arx-workflow'
import { bootProfile, writeNoHostOverlay } from './profile-process.ts'

let home: string | undefined
let dispose: (() => Promise<void>) | undefined

afterEach(async () => {
  await dispose?.()
  dispose = undefined
  vi.unstubAllEnvs()
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

/**
 * Every shipped preset mounts its own workflow engine behind a private realm, while the sandbox and its
 * policy live in the base bundle. A sandbox runner that does not exist shows that each engine reaches
 * them: a refusal proves that the script would have run under the barrier and that it has no fallback.
 */
describe('the workflow engine of the shipped presets', () => {
  it('refuses to run a script when the default file policy cannot be enforced', async () => {
    home = await realpath(await mkdtemp(join(tmpdir(), 'arx-workflow-confinement-')))
    vi.stubEnv('ARX_HOME', join(home, 'arx'))
    vi.stubEnv('ARX_TELEMETRY_DISABLED', '1')
    vi.stubEnv('ARX_PERMISSION_MODE', undefined)
    const workspace = join(home, 'workspace')
    await mkdir(workspace)
    const noBarrier = join(home, 'no-barrier.patch.yml')
    await writeFile(noBarrier, JSON.stringify([
      { id: 'sandbox', config: { runnerCommand: [join(home, 'missing-runner')], runnerFailureSignatures: ['unused'] } },
    ]))
    const { ctx, dispose: stop } = await bootProfile('web', [await writeNoHostOverlay(home), noBarrier])
    dispose = stop

    const outcomes: Record<string, string | undefined> = {}
    for (const preset of ['standard', 'code', 'cordis']) {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId(`workflow-${preset}`),
        meta: { cwd: workspace },
        setup: async (scope) => { await ctx.agentPresets.mount(scope, preset) },
      })
      const engine = ctx.agentPresets.serviceFor(agent, 'workflowEngine')
      const run = engine!.start({ script: 'return 1', meta: { name: 'one', description: 'Return one' }, parent: agent })
      outcomes[preset] = (await run.result).error?.replaceAll(home, '{{home}}').replaceAll('\\', '/')
      await run.dispose()
    }

    expect(outcomes).toMatchInlineSnapshot(`
      {
        "code": "sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access. Runner failure: Error: spawn {{home}}/missing-runner ENOENT",
        "cordis": "sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access. Runner failure: Error: spawn {{home}}/missing-runner ENOENT",
        "standard": "sandbox mode "workspace-write" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access. Runner failure: Error: spawn {{home}}/missing-runner ENOENT",
      }
    `)
  })
})
