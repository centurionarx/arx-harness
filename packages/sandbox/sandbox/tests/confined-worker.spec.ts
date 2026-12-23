/**
 * Behavior of {@link ConfinedWorker} over real child processes. A pass-through provider stands in for
 * the kernel barrier, so these tests run on every host; `arx-workflow-worker-thread` proves the
 * barrier itself with the real provider.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import { ConfinedWorker, SandboxUnavailableError, confinedWorkerRelayPath } from '@arx-ai/arx-sandbox'
import type { ConfinedArgv, ConfinedWorkerSpec, SandboxPolicy } from '@arx-ai/arx-sandbox'
import { SandboxProvider } from '@arx-ai/arx-sandbox'
import type { SubprocessHandle } from '@arx-ai/arx-subprocess'
import LocalSubprocessRuntime from '@arx-ai/arx-subprocess-local'
import { laneTimeoutAtLeast } from '../../../../scripts/coverage-partitions.ts'

vi.setConfig({ testTimeout: laneTimeoutAtLeast(30_000) })

type Wrap = (argv: readonly string[]) => string[]

class FakeSandbox extends SandboxProvider {
  wrap: Wrap = argv => [...argv]
  readonly calls: { argv: readonly string[]; policy: SandboxPolicy }[] = []

  confine(argv: readonly string[], policy: SandboxPolicy): ConfinedArgv {
    this.calls.push({ argv, policy })
    return { argv: this.wrap(argv), enforcement: 'full', denialSignatures: [], runnerFailureRules: [] }
  }
}

const entry = (body: string): URL =>
  new URL(`data:text/javascript,${encodeURIComponent(`import { parentPort, workerData } from 'node:worker_threads'\n${body}`)}`)

const ECHO = 'parentPort.on("message", message => parentPort.postMessage({ message, workerData, env: process.env }))'

/** One value as the line that the relay writes for it. */
const frame = (json: string): string => `\narx-relay=${Buffer.byteLength(json)}:${json}\n`

let ctx: Context
let sandbox: FakeSandbox
let workspace: string
const workers: ConfinedWorker[] = []

beforeEach(async () => {
  ctx = new Context()
  await ctx.plugin(FakeSandbox)
  await ctx.plugin(LocalSubprocessRuntime)
  sandbox = ctx.sandbox as FakeSandbox
  workspace = realpathSync(mkdtempSync(join(tmpdir(), 'arx-confined-worker-')))
})

afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.terminate()))
  await ctx.fiber.dispose()
  vi.unstubAllEnvs()
  rmSync(workspace, { recursive: true, force: true })
})

function start(body: string, over: Partial<ConfinedWorkerSpec> = {}) {
  const worker = new ConfinedWorker({
    sandbox,
    subprocess: ctx.subprocess,
    policy: { mode: 'read-only', workspaceRoot: workspace },
    entry: entry(body),
    workerData: null,
    graceMs: 1000,
    maxMessageBytes: 8 * 1024 * 1024,
    resourceLimits: {},
    captureOutput: false,
    busyReportMs: undefined,
    ...over,
  })
  workers.push(worker)
  const messages: unknown[] = []
  const errors: unknown[] = []
  worker.on('message', (message) => { messages.push(message) })
  worker.on('error', (error) => { errors.push(error) })
  const exit = new Promise<number>((resolve) => { worker.on('exit', resolve) })
  return { worker, messages, errors, exit }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    // Signal 0 only fails when the process is gone.
    return false
  }
}

describe('ConfinedWorker', () => {
  it('exchanges workerData and messages with the entry, which sees no environment', async () => {
    const { worker, messages, errors, exit } = start(ECHO, { workerData: { prompt: 'line\u2028separator' } })
    const large = 'x'.repeat(2_000_000)
    worker.postMessage('a\u2028b\u2029c\nd')
    worker.postMessage(large)
    await vi.waitFor(() => { expect(messages).toHaveLength(2) }, laneTimeoutAtLeast(20_000))
    expect(messages).toEqual([
      { message: 'a\u2028b\u2029c\nd', workerData: { prompt: 'line\u2028separator' }, env: {} },
      { message: large, workerData: { prompt: 'line\u2028separator' }, env: {} },
    ])
    await worker.terminate()
    await exit
    expect(errors).toEqual([])
  })

  it('wraps the relay under the given policy and starts it in the workspace with a minimal environment', async () => {
    vi.stubEnv('NODE_OPTIONS', '--no-warnings')
    vi.stubEnv('HARMLESS_SETTING', 'value')
    const spawned = vi.spyOn(ctx.subprocess, 'spawn')
    const { exit } = start('')
    expect(await exit).toBe(0)
    expect(sandbox.calls).toEqual([{
      argv: [process.execPath, confinedWorkerRelayPath],
      policy: { mode: 'read-only', workspaceRoot: workspace },
    }])
    const spec = spawned.mock.calls[0]![0]
    expect(spec.cwd).toBe(workspace)
    expect(Object.values(spec.env!).every(value => value === undefined)).toBe(true)
    expect(Object.keys(spec.env!)).toEqual(expect.arrayContaining(['NODE_OPTIONS', 'HARMLESS_SETTING']))
    expect(Object.keys(spec.env!).map(key => key.toUpperCase())).not.toContain('PATH')
  })

  it('reports an uncaught worker error with the worker stack, then the exit code', async () => {
    const { errors, exit } = start('parentPort.postMessage(1); throw new Error("boom in worker")')
    expect(await exit).toBe(1)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).stack).toMatch(/^Error: boom in worker\n {4}at data:text/)
  })

  it('refuses when the runner exits before the relay starts, and carries its diagnostics', async () => {
    sandbox.wrap = () => [process.execPath, '-e', 'console.error("runner: no barrier"); process.exit(9)']
    const { worker, messages, errors, exit } = start(ECHO)
    // Nothing reads this message, so the write fails; the exit is what the consumer must see.
    worker.postMessage('x'.repeat(2_000_000))
    expect(await exit).toBe(9)
    expect(messages).toEqual([])
    expect(errors).toEqual([expect.any(SandboxUnavailableError)])
    expect((errors[0] as Error).message).toContain('exit code 9: runner: no barrier')
  })

  it('refuses when the runner cannot be spawned or dies without diagnostics', async () => {
    sandbox.wrap = () => [join(workspace, 'missing-runner')]
    const missing = start(ECHO)
    expect(await missing.exit).toBe(1)
    expect(missing.errors).toEqual([expect.any(SandboxUnavailableError)])
    expect((missing.errors[0] as Error).message).toContain('ENOENT')

    sandbox.wrap = () => [process.execPath, '-e', 'process.kill(process.pid, "SIGKILL")']
    const killed = start(ECHO)
    expect(await killed.exit).toBe(1)
    expect(killed.errors).toEqual([expect.any(SandboxUnavailableError)])
  })

  it('names the signal that ended the runner', async () => {
    // Windows reports an exit code instead of a signal, so the outcome is supplied here.
    const handle = {
      collected: {},
      done: Promise.resolve({ exitCode: null, signal: 'SIGKILL' }),
      terminate: () => {},
      waitForExit: () => Promise.resolve(true),
    } as unknown as SubprocessHandle
    vi.spyOn(ctx.subprocess, 'spawn').mockReturnValue(handle)
    const { errors, exit } = start(ECHO)
    expect(await exit).toBe(1)
    expect((errors[0] as Error).message).toContain('Runner failure: exit code SIGKILL')
  })

  it('ignores output that is not a frame, including a partial line before one', async () => {
    const { messages, errors, exit } = start(`
      const { writeSync } = process.getBuiltinModule('node:fs')
      writeSync(1, 'plain text\\n42\\nnull\\n{"other":1}\\nno newline')
      console.log('worker stdout')
      parentPort.postMessage('kept')
    `)
    expect(await exit).toBe(0)
    expect(messages).toEqual(['kept'])
    expect(errors).toEqual([])
  })

  it('delivers the streams, busy time, and heap limit of the worker when asked', async () => {
    const { worker, errors, exit } = start(`
      process.stdout.write('out \u00e9')
      process.stderr.write('err')
      const until = performance.now() + 300
      while (performance.now() < until);
      setTimeout(() => { const hog = []; for (;;) hog.push(new Array(1e5).fill(1)) }, 200)
    `, { captureOutput: true, busyReportMs: 10, resourceLimits: { maxOldGenerationSizeMb: 16 } })
    const [stdout, stderr] = await Promise.all([text(worker.stdout), text(worker.stderr)])
    await exit
    expect({ stdout, stderr }).toEqual({ stdout: 'out \u00e9', stderr: 'err' })
    expect(worker.busyMs).toBeGreaterThan(250)
    expect(errors).toEqual([expect.objectContaining({ message: expect.stringContaining('memory limit') as string })])
  })

  it('stops a worker whose message is longer than the limit', async () => {
    const { messages, errors, exit } = start(`
      parentPort.postMessage('small')
      parentPort.postMessage('x'.repeat(100_000))
      parentPort.on('message', () => {})
    `, { maxMessageBytes: 50_000 })
    await exit
    expect(messages).toEqual(['small'])
    expect(errors).toEqual([new Error('confined worker sent a message over 50000 bytes, the limit for one result, log entry, or request')])
    expect((errors[0] as Error).stack).toBe((errors[0] as Error).message)
  })

  it.each([
    ['an error that is not text', '{"error":{"toString":1}}'],
    ['an error without a text name', '{"error":"a","name":1,"stack":"a"}'],
    ['an error without a text stack', '{"error":"a","name":"Error","stack":1}'],
    ['output that is not text', '{"stdout":[]}'],
    ['diagnostics that are not text', '{"stderr":{}}'],
    ['a busy time that is not a number', '{"busyMs":{"valueOf":1}}'],
    ['a value that is not an object', 'null'],
    ['text that is not JSON', '{"message":{"a"garbage'],
  ])('stops a worker that sends %s', async (_name, line) => {
    const { errors, exit } = start(`
      process.getBuiltinModule('node:fs').writeSync(1, workerData)
      parentPort.on('message', () => {})
    `, { workerData: frame(line) })
    await exit
    expect(errors).toEqual([new Error('confined worker sent a damaged message')])
  })

  it('shortens the message and stack of an error', async () => {
    const { errors, exit } = start('const error = new RangeError("m".repeat(100_000)); error.stack = "s".repeat(100_000); throw error')
    await exit
    expect(errors).toEqual([expect.objectContaining({ name: 'RangeError', message: 'm'.repeat(16_384), stack: 's'.repeat(16_384) })])
  })

  it.each([
    ['an error whose name has no text form', 'Object.assign(new Error("real cause"), { name: { toString: null } })', { name: 'Error', message: 'real cause' }],
    ['an error whose message and stack are not text', 'Object.assign(new Error(), { message: 5, stack: 6 })', { name: 'Error', message: '5', stack: '5' }],
    ['a value that is not an error and has no text form', '{ toString: null }', { name: 'Error', message: '{ toString: null }' }],
  ])('reports %s', async (_name, thrown, expected) => {
    const { errors, exit } = start(`throw ${thrown}`)
    await exit
    expect(errors).toEqual([expect.objectContaining(expected)])
  })

  it('stops the worker when a listener throws, instead of ending this process', async () => {
    const { worker, errors, exit } = start('parentPort.postMessage(1); parentPort.on("message", () => {})')
    const cause = new RangeError('listener')
    worker.on('message', () => { throw cause })
    await exit
    expect(errors).toEqual([new Error('confined worker message could not be processed: RangeError: listener', { cause })])
  })

  it('stops a worker whose line was cut by another program', async () => {
    const { errors, exit } = start(`
      process.getBuiltinModule('node:fs').writeSync(1, '\\narx-relay+30:{"message":"cut\\n')
      parentPort.on('message', () => {})
    `)
    await exit
    expect(errors).toEqual([new Error('confined worker sent a damaged message')])
  })

  it('keeps large messages intact while another program writes to the same output', async () => {
    const { messages, errors, exit } = start(`
      const { spawn } = process.getBuiltinModule('node:child_process')
      const child = spawn(process.execPath, ['-e', 'for (let i = 0; i < 3000; i++) process.stdout.write("x".repeat(i))'], { stdio: 'inherit' })
      const timer = setInterval(() => { parentPort.postMessage('\u00e9'.repeat(150_000)) }, 5)
      child.on('exit', () => { clearInterval(timer) })
    `)
    expect(await exit).toBe(0)
    expect(errors).toEqual([])
    expect(messages.length).toBeGreaterThan(5)
    expect(new Set(messages)).toEqual(new Set(['\u00e9'.repeat(150_000)]))
  })

  it('delivers large messages that are posted together', async () => {
    const { worker, messages, exit } = start('parentPort.on("message", message => parentPort.postMessage(message.length))', { maxMessageBytes: 1000 })
    const large = 'x'.repeat(5_000_000)
    for (let index = 0; index < 4; index += 1) worker.postMessage(large)
    await vi.waitFor(() => { expect(messages).toEqual([5_000_000, 5_000_000, 5_000_000, 5_000_000]) }, laneTimeoutAtLeast(20_000))
    await worker.terminate()
    await exit
  })

  it('delivers many small messages in linear time and in order', async () => {
    const { messages, errors, exit } = start('for (let index = 0; index < 200_000; index += 1) parentPort.postMessage(index)')
    expect(await exit).toBe(0)
    expect(errors).toEqual([])
    expect(messages).toHaveLength(200_000)
    expect(messages.every((message, index) => message === index)).toBe(true)
  })

  it('ends a worker that sends messages faster than they are read', async () => {
    // A program that inherits stdout leaves the pipe blocking on Linux, as it always is on Windows.
    const { messages, errors, exit } = start(`
      process.getBuiltinModule('node:child_process').spawnSync(process.execPath, ['-e', ''], { stdio: ['ignore', 1, 'ignore'] })
      const message = ' arx-relay='.repeat(70_000)
      for (let index = 0; index < 400; index += 1) parentPort.postMessage(message)
      parentPort.on('message', () => {})
    `)
    expect(await exit).toBe(1)
    expect(errors.map(String)).toEqual(['Error: the worker sends messages faster than they are read'])
    expect(new Set(messages.map(message => (message as string).length))).toEqual(new Set([770_000]))
  })

  it('stops a worker that no longer reads its messages', async () => {
    // The replacement for the relay never reads its stdin.
    sandbox.wrap = () => [process.execPath, '-e', 'console.log(JSON.stringify({ message: 1 }).replace(/^/, "arx-relay=13:")); setInterval(() => {}, 1000)']
    const { worker, messages, errors, exit } = start('')
    await vi.waitFor(() => { expect(messages).toEqual([1]) }, 10_000)
    const large = 'x'.repeat(70 * 1024 * 1024)
    for (let index = 0; index < 4; index += 1) worker.postMessage(large)
    await new Promise((resolve) => { setTimeout(resolve, 50) })
    expect(errors).toEqual([])
    worker.postMessage('one more')
    worker.postMessage('after the violation')
    expect(errors).toEqual([])
    await exit
    expect(errors).toEqual([new Error('confined worker stopped reading its messages')])
  })

  it('pauses the output after many chunks that cost almost no reading time', async () => {
    const stdout = new PassThrough()
    const pause = vi.spyOn(stdout, 'pause')
    const handle = { stdout, collected: {}, done: new Promise(() => {}), terminate: () => {}, waitForExit: () => Promise.resolve(true) }
    vi.spyOn(ctx.subprocess, 'spawn').mockReturnValue(handle as unknown as SubprocessHandle)
    const { worker } = start('')
    for (let index = 0; index < 100; index += 1) stdout.write('x')
    await vi.waitFor(() => { expect(pause).toHaveBeenCalled() })
    await vi.waitFor(() => { expect(stdout.readableLength).toBe(0) })
    await worker.terminate()
  })

  it('leaves the event loop free while a worker floods its output', async () => {
    const { worker, messages, exit } = start(`
      const { writeSync } = process.getBuiltinModule('node:fs')
      parentPort.postMessage('ready')
      const flood = Buffer.alloc(65536, 10)
      parentPort.on('message', () => {
        for (;;) { try { writeSync(1, flood) } catch (error) { if (error.code !== 'EAGAIN') throw error } }
      })
    `)
    await vi.waitFor(() => { expect(messages).toEqual(['ready']) }, 10_000)
    worker.postMessage('go')
    // Without a pause between chunks a flood keeps the event loop in the stream callback for seconds.
    let turns = 0
    const until = Date.now() + 500
    while (Date.now() < until) {
      await new Promise((resolve) => { setTimeout(resolve, 1) })
      turns += 1
    }
    expect(turns).toBeGreaterThan(10)
    await worker.terminate()
    await exit
  })

  it('survives a broken output pipe and still reports the exit', async () => {
    const spawned = vi.spyOn(ctx.subprocess, 'spawn')
    const { worker, messages, exit } = start(ECHO)
    worker.postMessage('up')
    await vi.waitFor(() => { expect(messages).toHaveLength(1) }, 10_000)
    const { stdin, stdout } = spawned.mock.results[0]!.value as SubprocessHandle
    stdout!.destroy(new Error('read EIO'))
    stdin!.end()
    expect(await exit).toBe(0)
  })

  it('does not start a process for data that JSON cannot carry', () => {
    const spawned = vi.spyOn(ctx.subprocess, 'spawn')
    const cyclic: unknown[] = []
    cyclic.push(cyclic)
    expect(() => start('', { workerData: cyclic })).toThrow(TypeError)
    expect(spawned).not.toHaveBeenCalled()
  })

  it('delivers nothing after terminate(), also from a listener', async () => {
    const { worker, messages, errors, exit } = start(`
      process.getBuiltinModule('node:fs').writeSync(1, workerData)
      parentPort.on('message', () => {})
    `, { workerData: frame('{"message":1}') + frame('{"message":2}') })
    worker.on('message', () => { void worker.terminate() })
    await exit
    expect(messages).toEqual([1])
    expect(errors).toEqual([])
  })

  it.skipIf(process.platform === 'win32')('stops programs that the worker left running', async () => {
    const { messages, exit } = start(`
      const { spawn } = process.getBuiltinModule('node:child_process')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
      parentPort.postMessage(child.pid)
      child.unref()
    `)
    expect(await exit).toBe(0)
    const pid = messages[0] as number
    await vi.waitFor(() => { expect(isAlive(pid)).toBe(false) }, 10_000)
  })

  it.skipIf(process.platform === 'win32')('closes its pipes when a program outside the process group holds them', async () => {
    const spawned = vi.spyOn(ctx.subprocess, 'spawn')
    const { messages, exit } = start(`
      const { spawn } = process.getBuiltinModule('node:child_process')
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 'ignore'], detached: true })
      parentPort.postMessage(child.pid)
      child.unref()
    `, { graceMs: 200 })
    expect(await exit).toBe(0)
    try {
      expect(isAlive(messages[0] as number)).toBe(true)
      const { stdin, stdout } = spawned.mock.results[0]!.value as SubprocessHandle
      expect([stdin!.destroyed, stdout!.destroyed]).toEqual([true, true])
    } finally {
      process.kill(messages[0] as number, 'SIGKILL')
    }
  })
})

describe('the relay', () => {
  it('exits when its host closes stdin, even while the worker spins', async () => {
    const relay = spawn(process.execPath, [confinedWorkerRelayPath], { stdio: ['pipe', 'pipe', 'ignore'] })
    const exit = new Promise<number | null>((resolve) => { relay.on('exit', resolve) })
    relay.stdin.write(`${JSON.stringify({ entry: entry('parentPort.postMessage(1); for (;;);').href, workerData: null, resourceLimits: {}, captureOutput: false })}\n`)
    await new Promise((resolve) => { relay.stdout.once('data', resolve) })
    relay.stdin.end()
    expect(await exit).toBe(0)
  })
})
