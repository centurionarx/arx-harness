import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { readServiceConfig, runService } from '../src/service.ts'

vi.mock('node:child_process', async original => ({ ...await original<object>(), execFile: vi.fn() }))
const notified = vi.mocked(execFile as unknown as (file: string, args: string[], done: (error: Error | null) => void) => void)

let root: string | undefined
afterEach(async () => {
  for (const event of ['SIGTERM', 'uncaughtException', 'unhandledRejection']) for (const listener of process.listeners(event as 'SIGTERM')) {
    if (!before.has(listener)) process.off(event, listener)
  }
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); notified.mockReset()
  if (root !== undefined) await rm(root, { recursive: true, force: true })
})
const before = new Set<unknown>(['SIGTERM', 'uncaughtException', 'unhandledRejection'].flatMap(event => process.listeners(event as 'SIGTERM')))

describe('readServiceConfig', () => {
  it('returns the parsed file, and names a wrong field or the wrong format without quoting the text', async () => {
    root = await mkdtemp(join(tmpdir(), 'arx-service-'))
    const path = join(root, 'config.json'), schema = z.object({ port: z.number() }).strict()
    await writeFile(path, '{"port":1}')
    expect(await readServiceConfig(path, schema)).toEqual({ port: 1 })
    await writeFile(path, '{"port":"secret-value"}')
    await expect(readServiceConfig(path, schema)).rejects.toThrow(/^(?!.*secret-value).*port/s)
    await writeFile(path, '{"port":secret-value')
    await expect(readServiceConfig(path, schema)).rejects.toThrow(/^the configuration is not valid JSON$/)
    await expect(readServiceConfig(join(root, 'missing'), schema)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('runService', () => {
  const stopped = () => new Promise<unknown>((resolve) => { vi.spyOn(process, 'exit').mockImplementation(((code: unknown) => { resolve(code) }) as never) })

  it('reports ready, answers the watchdog and exits with 0 after a clean stop', async () => {
    vi.useFakeTimers()
    vi.stubEnv('NOTIFY_SOCKET', '/run/notify'); vi.stubEnv('WATCHDOG_USEC', '3000000')
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true), close = vi.fn(() => Promise.resolve()), code = stopped()
    notified.mockImplementationOnce((_file, _args, done) => { done(null) }).mockImplementationOnce((_file, _args, done) => { done(new Error('gone')) })
    runService('service', close)
    await vi.advanceTimersByTimeAsync(1000)
    expect(notified.mock.calls.map(call => call[1])).toEqual([['--ready'], ['WATCHDOG=1']])
    expect(output.mock.calls).toEqual([['service: systemd-notify failed\n']])
    process.emit('SIGTERM')
    expect(await code).toBe(0)
    expect(close).toHaveBeenCalledOnce()
  })

  it('runs without a service manager and exits with 1 when the stop fails, naming only the class of the error', async () => {
    vi.stubEnv('NOTIFY_SOCKET', undefined); vi.stubEnv('WATCHDOG_USEC', undefined)
    const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true), code = stopped()
    runService('service', () => Promise.reject(new TypeError('secret-value')))
    process.emit('SIGTERM')
    expect(await code).toBe(1)
    expect(output.mock.calls).toEqual([['service: stop failed: TypeError\n']])
    expect(notified).not.toHaveBeenCalled()
  })
})
