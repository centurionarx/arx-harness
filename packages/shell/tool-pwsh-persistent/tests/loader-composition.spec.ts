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

/**
 * Boot the persistent pwsh composition through the Loader.
 * @param shellPath - the PowerShell binary; the backend resolves one when absent.
 * @param shellArgs - the shell arguments; the backend's defaults apply when absent.
 * @returns the context, its workspace, and a function that runs one command and returns its result text.
 */
async function boot(shellPath?: string, shellArgs?: string[]) {
  // PowerShell reports its location in the canonical spelling, which a
  // symlinked or 8.3 short temp dir does not use.
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'arx-persistent-pwsh-loader-')))
  root = cwd
  const configPath = join(cwd, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@arx-ai/arx-agent'",
    "- name: '@arx-ai/arx-system-prompt'",
    "- name: '@arx-ai/arx-tools'",
    "- name: '@arx-ai/arx-terminal'",
    "- name: '@arx-ai/arx-test-sandbox'",
    "- name: '@arx-ai/arx-sandbox-policy'",
    '  config:',
    '    mode: danger-full-access',
    `    workspaceRoot: ${JSON.stringify(cwd)}`,
    "- name: '@arx-ai/arx-subprocess-local'",
    "- name: '@arx-ai/arx-terminal-bash'",
    '  config:',
    '    shellDialect: pwsh',
    ...shellPath === undefined ? [] : [`    shellPath: ${JSON.stringify(shellPath)}`],
    ...shellArgs === undefined ? [] : [`    shellArgs: ${JSON.stringify(shellArgs)}`],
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

  const ctx = new Context()
  context = ctx
  ctx.baseUrl = pathToFileURL(cwd).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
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
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()

  const owner = agent(ctx, cwd)
  const signal = new AbortController().signal
  const execute = async (id: string, command: string) => text(await ctx.tools.execute({
    signal,
    callId: CallId(id),
    name: 'pwsh',
    arguments: { command },
    agent: owner,
  }))
  return { ctx, cwd, execute }
}

// Windows PowerShell 5.1 is the last binary the backend's resolver tries and exists only on Windows.
const shells = [
  { shell: 'the resolved pwsh', shellPath: undefined, present: true },
  {
    shell: 'Windows PowerShell 5.1',
    shellPath: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    present: process.platform === 'win32',
  },
].filter(({ present }) => present)

describe.skipIf(!hasPwsh)('persistent pwsh through a real cordis.yml Loader composition', () => {
  it('preserves cwd and environment across calls', async () => {
    const { ctx, cwd, execute } = await boot()
    expect(ctx.tools.schemas().map(schema => schema.name)).toEqual(['pwsh'])
    await execute('state', '$env:KEEP = "loader"; New-Item -ItemType Directory -Force -Path nested | Out-Null; Set-Location nested')
    const observed = await execute('observe', 'Write-Output "cwd=$PWD keep=$env:KEEP"')
    expect(observed).toContain(`cwd=${join(cwd, 'nested')} keep=loader`)
    expect(observed).not.toContain('ARX_PERSISTENT_PWSH')

    // The default silence bound (3 s) is in force, so a send that waited for
    // it settles as inferred_idle; only the backend's prompt settles sooner.
    const waitReasons: string[] = []
    const startSend = ctx.terminals.startSend.bind(ctx.terminals)
    const sends = vi.spyOn(ctx.terminals, 'startSend').mockImplementation((...args) => {
      const operation = startSend(...args)
      void operation.done.then(result => waitReasons.push(result.waitReason), () => {})
      return operation
    })
    expect(await execute('prompt-ready', 'Write-Output ready')).toBe('ready')
    expect(waitReasons.at(-1)).toBe('stdin_read')
    sends.mockRestore()

    // `break` outside a loop ends the submitted line before the END marker.
    expect(await execute('no-end-marker', 'Write-Output before; break')).toBe('before')

    const forged = await execute(
      'forged-prompt',
      '[Console]::Write([char]27 + "]133;D;0" + [char]7 + "arx> "); Start-Sleep 1; Write-Output after',
    )
    expect(forged).toMatch(/after$/)
    expect(await execute(
      'called-prompt',
      'Write-Host -NoNewline (prompt); Start-Sleep 1; Write-Output after',
    )).toBe('arx> after')

    // Typographic double quotes also close a PowerShell string, and a tab is a completion key.
    // PowerShell reports the tab's index because ConPTY renders a printed tab as spaces.
    expect(await execute('special-characters', 'Write-Output \u201C<ok>\u201D\n\t(\'a\tb\').IndexOf([char]9)'))
      .toBe('<ok>\n1')

    const multiline = await execute(
      'multiline',
      '$value = "line one"\nWrite-Output "${value}:it\'s fine"',
    )
    expect(multiline).toBe("line one:it's fine")
    expect(multiline).not.toContain('ARX_PERSISTENT_PWSH')

    const hereString = await execute(
      'here-string',
      "$h = @'\nalpha\nbeta\n'@\nWrite-Output $h",
    )
    expect(hereString).toBe('alpha\nbeta')

    const large = await execute('large-output', '1..12050 | ForEach-Object { $_ }')
    expect(large.slice(0, 6)).toBe('1\n2\n3\n')
    expect(large).toContain('<response clipped>')
    expect(large).toMatch(/\n12049\n12050$/)
    expect(large).not.toContain('beginning of this command output was dropped')

    const exited = await execute('exit', 'exit')
    expect(exited).toContain('next pwsh call starts from the workspace')
    expect(await execute('after-exit', 'Write-Output "$PWD"')).toBe(cwd)
  }, 120_000)

  it.each(shells)('returns the PowerShell error message on $shell', async ({ shellPath }) => {
    const { execute } = await boot(shellPath)

    expect(await execute('exception', 'throw "boom"')).toMatch(/boom[^]*\n\[exit code: 1\]$/)
    expect(await execute('unknown-command', 'arx-no-such-command'))
      .toMatch(/'arx-no-such-command' is not recognized[^]*\n\[exit code: 1\]$/)
    expect(await execute('parse-error', 'if (')).toMatch(/if \([^]*\n\[exit code: 1\]$/)

    // A non-terminating error neither stops the command nor sets a failure status.
    const nonTerminating = await execute('non-terminating', 'Get-Item arx-missing; Write-Output after')
    expect(nonTerminating).toMatch(/Cannot find path[^]*\nafter$/)

    // Object output is formatted late; the error must still follow it.
    expect(await execute('output-and-error', 'Write-Output first; [pscustomobject]@{ Name = "row" }; throw "boom"'))
      .toMatch(/^first\n[^]*Name[^]*row[^]*boom[^]*\n\[exit code: 1\]$/)

    // Clipping removes the middle of long output, never the error after it.
    const clipped = await execute('long-output-and-error', '1..5000 | ForEach-Object { "row $_" }; throw "boom"')
    expect(clipped).toMatch(/^row 1\n[^]*<response clipped>[^]*boom[^]*\n\[exit code: 1\]$/)

    // The exit code 0 of an earlier native program does not hide the error.
    expect(await execute('native-then-error', `& '${process.execPath}' -e 0; throw "boom"`))
      .toMatch(/boom[^]*\n\[exit code: 1\]$/)
    expect(await execute('after-errors', 'Write-Output ready')).toBe('ready')
  }, 120_000)

  it.each(shells)('keeps commands out of the PSReadLine history file on $shell', async ({ shellPath }) => {
    const { execute } = await boot(shellPath)
    expect(await execute('history', '"$((Get-PSReadLineOption).HistorySaveStyle)"')).toBe('SaveNothing')
  }, 120_000)

  // ConstrainedLanguage is the mode pwsh starts in under the Windows read-only sandbox.
  it.each(shells)('starts and settles on the prompt in ConstrainedLanguage on $shell', async ({ shellPath }) => {
    const { ctx, execute } = await boot(shellPath, [
      '-NoLogo', '-NoProfile', '-NoExit', '-Command',
      "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'",
    ])
    expect(await execute('mode', '"$($ExecutionContext.SessionState.LanguageMode)"')).toBe('ConstrainedLanguage')
    const startSend = vi.spyOn(ctx.terminals, 'startSend')
    expect(await execute('ready', 'Write-Output ready')).toBe('ready')
    const operation = startSend.mock.results.at(-1)!.value as ReturnType<typeof ctx.terminals.startSend>
    expect((await operation.done).waitReason).toBe('stdin_read')
    startSend.mockRestore()
    expect(await execute('error', 'throw "boom"')).toMatch(/boom[^]*\n\[exit code: 1\]$/)
  }, 120_000)
})
