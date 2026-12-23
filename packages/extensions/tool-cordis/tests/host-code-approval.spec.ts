/** `cordis_run` asks the user before Host code starts in a session whose file policy confines it. */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@arx-ai/cordis'
import Timer from '@arx-ai/cordis-plugin-timer'
import type { Agent } from '@arx-ai/arx-agent'
import DynamicCordisRunnerService from '@arx-ai/arx-cordis-host-runner'
import { CallId } from '@arx-ai/arx-llm'
import SandboxPolicyService from '@arx-ai/arx-sandbox-policy'
import type { SandboxMode } from '@arx-ai/arx-sandbox'
import SystemPrompt from '@arx-ai/arx-system-prompt'
import ToolRuntime from '@arx-ai/arx-tools'
import ApprovalService from '@arx-ai/arx-user-approval'
import type { ApprovalOutcome } from '@arx-ai/arx-user-approval'
import * as ToolCordis from '../src/index.ts'

let ctx: Context
let events: { type: string; data: unknown }[]
let agent: Agent

async function mount(mode: SandboxMode | undefined, approval = true): Promise<void> {
  ctx = new Context()
  await ctx.plugin(Timer)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  if (mode !== undefined) await ctx.plugin(SandboxPolicyService, { mode, workspaceRoot: process.cwd() })
  if (approval) await ctx.plugin(ApprovalService)
  await ctx.plugin(DynamicCordisRunnerService)
  await ctx.plugin(ToolCordis)
  events = [{ type: 'turn/start', data: {} }]
  const session = { header: { cwd: process.cwd() }, id: 'S-a', events, append: (type: string, data: unknown) => { events.push({ type, data }) } }
  agent = { id: 'S-a', session, steer() {}, inject() {} } as unknown as Agent
}

/** Answer every approval request with one outcome, and return the reasons that the user reads. */
function answer(outcome: ApprovalOutcome): string[] {
  const reasons: string[] = []
  ctx.on('approval/request', (request) => {
    reasons.push(request.reason ?? '')
    return Promise.resolve(outcome)
  })
  return reasons
}

const HOST = 'return { apply(ctx) { ctx.provide("approvedService", true) } }'

function define(code: { host?: string; client?: string }, name = 'helper') {
  return ctx.dynamicCordisRunner.define({
    sessionId: agent.id, plugin: { kind: 'new', idPrefix: 'test' }, name, purpose: 'test', code,
  })
}

function run({ pluginId, packageId }: { pluginId: string; packageId: string }) {
  return ctx.tools.execute({
    name: 'cordis_run',
    callId: CallId('call-1'),
    arguments: { pluginId, packageId, mode: 'run' },
    agent,
    signal: new AbortController().signal,
  })
}

const started = (): boolean => ctx.get('approvedService') !== undefined

afterEach(async () => { await ctx.fiber.dispose() })

describe('cordis_run approval of Host code', () => {
  it.each(['read-only', 'workspace-write'] as const)('%s: starts only after approval, and asks again for every activation', async (mode) => {
    await mount(mode)
    const reasons = answer('allowed-once')
    const defined = define({ host: HOST }, 'a "safe" name')
    expect((await run(defined)).isError).toBe(false)
    expect(started()).toBe(true)
    expect((await run(defined)).isError).toBe(false)
    expect(reasons).toHaveLength(2)
    expect(reasons[0]).toBe('escalate sandbox to danger-full-access: this plugin code runs inside the arx process with full access '
      + 'to your computer, and no sandbox limits it. It can read, change, and delete any of your files and start programs. '
      + `Package ${defined.pluginId}/${defined.packageId}, named by the model: "a \\"safe\\" name"`)
  })

  it.each([
    ['rejected', 'the user rejected escalating this activation to "danger-full-access"'],
    ['cancelled', 'approval for escalating to "danger-full-access" was cancelled'],
    ['unavailable', 'sandbox escalation to "danger-full-access" requires approval, but no approval channel is available'],
  ] as const)('does not start the code when the answer is %s', async (outcome, message) => {
    await mount('read-only')
    answer(outcome)
    const result = await run(define({ host: HOST }))
    expect(result).toMatchObject({ isError: true, error: { message } })
    expect(started()).toBe(false)
  })

  it('refuses without an approval service', async () => {
    await mount('read-only', false)
    const result = await run(define({ host: HOST }))
    expect(result).toMatchObject({ isError: true, error: { message: expect.stringContaining('no approval service is composed') as string } })
    expect(started()).toBe(false)
  })

  it.each(['danger-full-access', undefined] as const)('does not ask when the file policy is %s', async (mode) => {
    await mount(mode)
    const reasons = answer('rejected')
    expect((await run(define({ host: HOST }))).isError).toBe(false)
    expect(started()).toBe(true)
    expect(reasons).toEqual([])
  })

  it('leaves a package without Host code to the approval card, which one approval replaces when both halves exist', async () => {
    await mount('read-only')
    const reasons = answer('allowed-once')
    const client = 'return { apply() {} }'
    expect((await run(define({ client }))).value).toMatchObject({ status: 'awaiting-approval' })
    expect(reasons).toEqual([])
    expect((await run(define({ host: HOST, client }))).value).toMatchObject({ status: 'starting' })
    expect(reasons).toHaveLength(1)
  })

  it('reports an unknown package without asking', async () => {
    await mount('read-only')
    const reasons = answer('allowed-once')
    const { pluginId } = define({ host: HOST })
    expect(await run({ pluginId, packageId: 'pkg-9' })).toMatchObject({ isError: true })
    expect(await run({ pluginId: 'other', packageId: 'pkg-9' })).toMatchObject({ isError: true })
    expect(reasons).toEqual([])
  })
})
