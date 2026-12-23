import { spawnSync } from 'node:child_process'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import Loader from '@arx-ai/cordis-plugin-loader'
import Include from '@arx-ai/cordis-plugin-include'
import { CallId } from '@arx-ai/arx-llm'
import { Session, SessionId } from '@arx-ai/arx-session'
import AgentRegistry, { Inbox } from '@arx-ai/arx-agent'
import type { Agent } from '@arx-ai/arx-agent'
import TerminalSessionService from '@arx-ai/arx-terminal'
import * as TerminalBash from '@arx-ai/arx-terminal-bash'
import SandboxProvider from '@arx-ai/arx-sandbox'
import type { ConfinedArgv, SandboxPolicy } from '@arx-ai/arx-sandbox'
import SandboxPolicyService from '@arx-ai/arx-sandbox-policy'
import LocalSubprocessService from '@arx-ai/arx-subprocess-local'
import { resolvePwshPath } from '@arx-ai/arx-pwsh-local/src/resolve.ts'
import SystemPrompt from '@arx-ai/arx-system-prompt'
import ToolRegistry from '@arx-ai/arx-tools'
import * as ToolPwshPersistent from '@arx-ai/arx-tool-pwsh-persistent'

const hasPwsh = spawnSync(
  resolvePwshPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$true'],
  { encoding: 'utf8' },
).status === 0

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

class PassthroughSandbox extends SandboxProvider {
  confine(argv: readonly string[], _policy: SandboxPolicy): ConfinedArgv {
    return { argv: [...argv], enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

function agent(ctx: Context, cwd: string): Agent {
  const id = SessionId('persistent-pwsh-loader-agent')
  const scope = ctx.plugin(() => {})
  const session = Session.create(id, [], { version: 0, id, createdAt: 0, cwd })
  const value: Agent = {
    id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle',
    ctx: scope.ctx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
  ctx.agents.register(value)
  return value
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

describe.skipIf(!hasPwsh)('persistent pwsh through a real cordis.yml Loader composition', () => {
  it('preserves cwd and environment across calls', async () => {
    // PowerShell reports its location in the canonical spelling, which a
    // symlinked or 8.3 short temp dir does not use.
    root = await realpath(await mkdtemp(join(tmpdir(), 'arx-persistent-pwsh-loader-')))
    const configPath = join(root, 'cordis.yml')
    await writeFile(configPath, [
      "- name: '@arx-ai/arx-agent'",
      "- name: '@arx-ai/arx-system-prompt'",
      "- name: '@arx-ai/arx-tools'",
      "- name: '@arx-ai/arx-terminal'",
      "- name: '@arx-ai/arx-test-sandbox'",
      "- name: '@arx-ai/arx-sandbox-policy'",
      '  config:',
      '    mode: danger-full-access',
      `    workspaceRoot: ${JSON.stringify(root)}`,
      "- name: '@arx-ai/arx-subprocess-local'",
      "- name: '@arx-ai/arx-terminal-bash'",
      '  config:',
      '    shellDialect: pwsh',
      '    pollIntervalMs: 10',
      // Past the send bound: only the prompt or silence settles, as on Windows.
      '    exactProbeAfterMs: 60000',
      '    scrollbackLines: 20000',
      '    timeoutMs: 30000',
      '    disposeGraceMs: 500',
      "- name: '@arx-ai/arx-tool-pwsh-persistent'",
      '  config:',
      // Streaming 12,050 lines through ConPTY can take over 20 s on a Windows
      // runner shared with the coverage partitions.
      '    timeoutMs: 60000',
      '',
    ].join('\n'))

    context = new Context()
    context.baseUrl = pathToFileURL(root).href + '/'
    await context.plugin(Loader)
    context.loader.builtins.include = Include
    const modules = new Map<string, unknown>([
      ['@arx-ai/arx-agent', AgentRegistry],
      ['@arx-ai/arx-system-prompt', SystemPrompt],
      ['@arx-ai/arx-tools', ToolRegistry],
      ['@arx-ai/arx-terminal', TerminalSessionService],
      ['@arx-ai/arx-test-sandbox', PassthroughSandbox],
      ['@arx-ai/arx-sandbox-policy', SandboxPolicyService],
      ['@arx-ai/arx-subprocess-local', LocalSubprocessService],
      ['@arx-ai/arx-terminal-bash', TerminalBash],
      ['@arx-ai/arx-tool-pwsh-persistent', ToolPwshPersistent],
    ])
    context.loader.internal = {
      version: 'v2',
      async import(specifier: string) {
        if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
        return modules.get(specifier)
      },
    } as unknown as NonNullable<typeof context.loader.internal>
    await context.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
    await context.loader.await()

    const owner = agent(context, root)
    const signal = new AbortController().signal
    const execute = (id: string, command: string) => context!.tools.execute({
      signal,
      callId: CallId(id),
      name: 'pwsh',
      arguments: { command },
      agent: owner,
    })

    expect(context.tools.schemas().map(schema => schema.name)).toEqual(['pwsh'])
    await execute('state', '$env:KEEP = "loader"; New-Item -ItemType Directory -Force -Path nested | Out-Null; Set-Location nested')
    const observed = text(await execute('observe', 'Write-Output "cwd=$PWD keep=$env:KEEP"'))
    expect(observed).toContain(`cwd=${join(root, 'nested')} keep=loader`)
    expect(observed).not.toContain('ARX_PERSISTENT_PWSH')

    // The default silence bound (3 s) is in force, so a send that waited for
    // it settles as inferred_idle; only the backend's prompt settles sooner.
    const waitReasons: string[] = []
    const startSend = context.terminals.startSend.bind(context.terminals)
    const sends = vi.spyOn(context.terminals, 'startSend').mockImplementation((...args) => {
      const operation = startSend(...args)
      void operation.done.then(result => waitReasons.push(result.waitReason), () => {})
      return operation
    })
    expect(text(await execute('prompt-ready', 'Write-Output ready'))).toBe('ready')
    expect(waitReasons.at(-1)).toBe('stdin_read')
    sends.mockRestore()

    // `break` outside a loop ends the submitted line before the END marker.
    expect(text(await execute('no-end-marker', 'Write-Output before; break'))).toBe('before')

    const forged = text(await execute(
      'forged-prompt',
      '[Console]::Write([char]27 + "]133;D;0" + [char]7 + "arx> "); Start-Sleep 1; Write-Output after',
    ))
    expect(forged).toMatch(/after$/)
    expect(text(await execute(
      'called-prompt',
      'Write-Host -NoNewline (prompt); Start-Sleep 1; Write-Output after',
    ))).toBe('arx> after')

    // Typographic double quotes also close a PowerShell string, and a tab is a completion key.
    // PowerShell reports the tab's index because ConPTY renders a printed tab as spaces.
    expect(text(await execute('special-characters', 'Write-Output \u201C<ok>\u201D\n\t(\'a\tb\').IndexOf([char]9)')))
      .toBe('<ok>\n1')

    const multiline = text(await execute(
      'multiline',
      '$value = "line one"\nWrite-Output "${value}:it\'s fine"',
    ))
    expect(multiline).toBe("line one:it's fine")
    expect(multiline).not.toContain('ARX_PERSISTENT_PWSH')

    const hereString = text(await execute(
      'here-string',
      "$h = @'\nalpha\nbeta\n'@\nWrite-Output $h",
    ))
    expect(hereString).toBe('alpha\nbeta')

    const large = text(await execute('large-output', '1..12050 | ForEach-Object { $_ }'))
    expect(large.slice(0, 6)).toBe('1\n2\n3\n')
    expect(large).toContain('<response clipped>')
    expect(large).not.toContain('beginning of this command output was dropped')

    const exited = text(await execute('exit', 'exit'))
    expect(exited).toContain('next pwsh call starts from the workspace')
    expect(text(await execute('after-exit', 'Write-Output "$PWD"'))).toBe(root)
  }, 120_000)
})
