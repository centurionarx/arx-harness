import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { withFileLock, writeFileAtomic } from '../src/index.ts'

const state = vi.hoisted(() => ({
  lockCreateEPERMFailures: 0,
  guardCreateFailure: undefined as Error | undefined,
  /** Results for the next reads of a `.lock` path, consumed in order before the real file. */
  lockReads: [] as (string | Error)[],
  procStat: undefined as string | Error | undefined,
  readlinkFailure: undefined as Error | undefined,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    writeFile: (async (path: unknown, ...rest: never[]) => {
      if (state.lockCreateEPERMFailures > 0 && String(path).endsWith('.lock')) {
        state.lockCreateEPERMFailures -= 1
        throw Object.assign(new Error('EPERM: injected exclusive-create failure'), { code: 'EPERM' })
      }
      if (state.guardCreateFailure !== undefined && String(path).includes('.takeover-')) throw state.guardCreateFailure
      return (actual.writeFile as (path: unknown, ...args: never[]) => Promise<void>)(path, ...rest)
    }) as typeof actual.writeFile,
    readFile: (async (path: unknown, ...rest: never[]) => {
      const name = String(path)
      const injected = name.endsWith('.lock') ? state.lockReads.shift() : undefined
      if (injected === undefined && state.procStat !== undefined && /^\/proc\/\d+\/stat$/.test(name)) {
        if (state.procStat instanceof Error) throw state.procStat
        return state.procStat
      }
      if (injected instanceof Error) throw injected
      if (injected !== undefined) return injected
      return (actual.readFile as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readFile,
    readlink: (async (path: unknown, ...rest: never[]) => {
      if (state.readlinkFailure !== undefined) throw state.readlinkFailure
      return (actual.readlink as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readlink,
  }
})

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

afterEach(() => {
  state.lockCreateEPERMFailures = 0
  state.guardCreateFailure = undefined
  state.lockReads = []
  state.procStat = undefined
  state.readlinkFailure = undefined
  Object.defineProperty(process, 'platform', originalPlatform)
  vi.restoreAllMocks()
})

function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value })
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'arx-atomic-write-'))
}

/** Resolve once the lockfile exists, so contention is measured against a held lock. */
async function waitForLock(lockPath: string): Promise<void> {
  for (;;) {
    try {
      await stat(lockPath)
      return
    } catch {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
}

const lockHolder = fileURLToPath(new URL('./fixtures/lock-holder.ts', import.meta.url))

/** Start a separate Node process that takes the writer lock for `target` and keeps it until killed. */
async function holdLockInChild(target: string): Promise<ChildProcess> {
  // The fixture loads no Cordis config, so it runs as erasable TypeScript under plain Node.
  const child = spawn(process.execPath, [lockHolder, target], { stdio: ['ignore', 'pipe', 'inherit'] })
  let output = ''
  child.stdout.setEncoding('utf8')
  await new Promise<void>((resolve, reject) => {
    child.once('exit', (code) => { reject(new Error(`lock holder exited with ${String(code)} before holding the lock`)) })
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (output.includes('held\n')) resolve()
    })
  })
  return child
}

/**
 * A pid no process can hold: above every platform's pid limit, and not a
 * multiple of four as Windows pids are. A real exited pid could be reused
 * before the assertion runs.
 */
const NO_SUCH_PID = 2 ** 31 - 1

/** A lock record in the format this release writes, for an owner on this host. */
async function lockRecord(fields: { pid: number; start?: string | null; host?: string }): Promise<string> {
  const pidNamespace = process.platform === 'linux' ? await readlink('/proc/self/ns/pid') : null
  return `${JSON.stringify({ pid: fields.pid, host: fields.host ?? hostname(), start: fields.start ?? null, pidNamespace, nonce: createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 16) })}\n`
}

/** The guard a contender creates while removing the lock record `record`. */
function guardFor(lockPath: string, record: string): string {
  return `${lockPath}.takeover-${createHash('sha256').update(record).digest('hex').slice(0, 16)}`
}

/** Kill a lock holder without letting it release, as a crash does, and wait for its exit. */
async function crash(child: ChildProcess): Promise<void> {
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
}

describe('writeFileAtomic', () => {
  it('creates the file and its parents with exactly the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'nested', 'deep', 'doc.yaml')
    await writeFileAtomic(target, 'a: 1\n', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('a: 1\n')
    if (process.platform !== 'win32') expect((await stat(target)).mode & 0o777).toBe(0o600)
  })

  it('replaces existing content and narrows a wider-permission file to the stated mode', async () => {
    const dir = await scratch()
    const target = join(dir, 'doc.yaml')
    await writeFile(target, 'old', { mode: 0o644 })
    await writeFileAtomic(target, 'new', { mode: 0o600 })
    expect(await readFile(target, 'utf8')).toBe('new')
    if (process.platform !== 'win32') expect((await stat(target)).mode & 0o777).toBe(0o600)
  })

  it('replaces a symlinked target itself without writing through to the referent', async () => {
    const dir = await scratch()
    const victim = join(dir, 'victim')
    await writeFile(victim, 'victim-content')
    const target = join(dir, 'doc.yaml')
    await symlink(victim, target)
    await writeFileAtomic(target, 'replaced', { mode: 0o600 })
    expect((await lstat(target)).isSymbolicLink()).toBe(false)
    expect(await readFile(target, 'utf8')).toBe('replaced')
    expect(await readFile(victim, 'utf8')).toBe('victim-content')
  })

  it('leaves no temp sibling and rethrows when the rename fails', async () => {
    const dir = await scratch()
    const target = join(dir, 'occupied')
    await mkdir(target)
    await expect(writeFileAtomic(target, 'content', { mode: 0o600 })).rejects.toThrow()
    expect((await readdir(dir)).filter(entry => entry.includes('.tmp'))).toEqual([])
  })
})

describe('withFileLock', () => {
  it('retries an EPERM while the lock is held and acquires the lock once it is released', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, 'holder\n')
    const release = setTimeout(() => { void rm(lockPath, { force: true }) }, 50)
    state.lockCreateEPERMFailures = 1
    let called = false

    try {
      await withFileLock(target, async () => { called = true })
    } finally {
      clearTimeout(release)
    }
    expect(called).toBe(true)
  })

  it('waits out a non-Windows EPERM while the lock path exists, then rethrows it', async () => {
    platform('linux')
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    await writeFile(lockPath, 'holder\n')
    const operation = vi.fn(async () => {})
    state.lockCreateEPERMFailures = Number.POSITIVE_INFINITY
    const started = Date.now()

    await expect(withFileLock(target, operation, { waitMs: 100 })).rejects.toMatchObject({ code: 'EPERM' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
    expect(operation).not.toHaveBeenCalled()
    expect(await readFile(lockPath, 'utf8')).toBe('holder\n')
  })

  it('preserves EPERM when no lock path exists', async () => {
    platform('linux')
    const dir = await scratch()
    const operation = vi.fn(async () => {})
    state.lockCreateEPERMFailures = 1

    await expect(withFileLock(join(dir, 'document'), operation)).rejects.toMatchObject({ code: 'EPERM' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('retries a Windows EPERM whose lock finished its pending deletion before the retry', async () => {
    platform('win32')
    const dir = await scratch()
    const operation = vi.fn(async () => 'acquired')
    state.lockCreateEPERMFailures = 1

    await expect(withFileLock(join(dir, 'document'), operation)).resolves.toBe('acquired')
    expect(operation).toHaveBeenCalledOnce()
  })

  it('rethrows a Windows EPERM that outlasts the wait instead of reporting a timeout', async () => {
    platform('win32')
    const dir = await scratch()
    const operation = vi.fn(async () => {})
    state.lockCreateEPERMFailures = Number.POSITIVE_INFINITY

    await expect(withFileLock(join(dir, 'document'), operation, { waitMs: 50 }))
      .rejects.toMatchObject({ code: 'EPERM' })
    expect(operation).not.toHaveBeenCalled()
  })

  it('takes over the lock of a writer that died while holding it', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await crash(await holdLockInChild(target))
    await expect(stat(`${target}.lock`)).resolves.toBeDefined()

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('keeps the lock of a live writer in another process', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const holder = await holdLockInChild(target)
    try {
      const record = await readFile(`${target}.lock`, 'utf8')
      const operation = vi.fn(async () => {})
      await expect(withFileLock(target, operation, { waitMs: 200 })).rejects.toThrow(/timed out waiting for the writer lock/)
      expect(operation).not.toHaveBeenCalled()
      expect(await readFile(`${target}.lock`, 'utf8')).toBe(record)
    } finally {
      await crash(holder)
    }
  })

  it.each([
    ['another host', async () => lockRecord({ pid: NO_SUCH_PID, host: `${hostname()}-elsewhere` })],
    ['an earlier release', async () => `${NO_SUCH_PID}\n`],
    ['a partial write', async () => ''],
    ['a JSON scalar', async () => '42\n'],
    ['JSON null', async () => 'null\n'],
    ['an invalid pid', async () => (await lockRecord({ pid: 1 })).replace('"pid":1', '"pid":-1')],
    ['a missing host', async () => (await lockRecord({ pid: NO_SUCH_PID })).replace(/"host":"[^"]*",/, '')],
    ['a non-string start', async () => (await lockRecord({ pid: NO_SUCH_PID })).replace('"start":null', '"start":7')],
  ])('keeps a lock whose record comes from %s', async (_source, record) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await record()
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('keeps a lock whose owner exists but belongs to another user', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, content)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM: owned by another user'), { code: 'EPERM' })
    })

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(kill).toHaveBeenCalled()
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('takes over a lock whose pid a later process reuses', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    // This test process stands in for the unrelated process that received the dead owner's pid.
    await writeFile(`${target}.lock`, await lockRecord({ pid: process.pid, start: 'earlier-boot:1' }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it.skipIf(process.platform !== 'linux')('keeps a live owner whose start time cannot be read', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const holder = await holdLockInChild(target)
    try {
      state.procStat = Object.assign(new Error('ENOENT: injected /proc race'), { code: 'ENOENT' })
      await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
      state.procStat = 'pid (comm'
      await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    } finally {
      await crash(holder)
    }
  })

  it.each([null, 'recorded-on-linux:1'])('keeps a live owner with start %s on a platform without start times', async (start) => {
    platform('darwin')
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = `${JSON.stringify({ pid: process.pid, host: hostname(), start, pidNamespace: null, nonce: 'n' })}\n`
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('judges no namespace when /proc does not expose it', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, content)
    state.readlinkFailure = Object.assign(new Error('ENOENT: no namespace link'), { code: 'ENOENT' })

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('lets exactly one contender at a time hold a lock taken over from a dead owner', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: NO_SUCH_PID }))
    let active = 0
    let maxActive = 0
    const operation = async (): Promise<void> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 10))
      active -= 1
    }

    await Promise.all(Array.from({ length: 4 }, () => withFileLock(target, operation)))
    expect(maxActive).toBe(1)
    expect(await readdir(dir)).toEqual([])
  })

  it('removes a takeover guard whose creator died before the stale lock', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    const record = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(lockPath, record)
    await writeFile(guardFor(lockPath, record), await lockRecord({ pid: NO_SUCH_PID }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    expect(await readdir(dir)).toEqual([])
  })

  it('backs off while a live contender holds the takeover guard', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    const record = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(lockPath, record)
    await writeFile(guardFor(lockPath, record), await lockRecord({ pid: process.pid }))

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(lockPath, 'utf8')).toBe(record)
  })

  it('keeps a lock that changed between the liveness check and its removal', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lockPath = `${target}.lock`
    const live = await lockRecord({ pid: process.pid })
    await writeFile(lockPath, live)
    state.lockReads = [await lockRecord({ pid: NO_SUCH_PID }), live]

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(lockPath, 'utf8')).toBe(live)
    expect(await readdir(dir)).toEqual(['document.lock'])
  })

  it('retries when the lock disappears or is pending deletion before its record is read', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const release = setTimeout(() => { void rm(`${target}.lock`, { force: true }) }, 40)
    await writeFile(`${target}.lock`, 'holder\n')
    state.lockReads = [
      Object.assign(new Error('ENOENT: injected'), { code: 'ENOENT' }),
      Object.assign(new Error('EPERM: injected pending deletion'), { code: 'EPERM' }),
    ]

    try {
      await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    } finally {
      clearTimeout(release)
    }
    expect(state.lockReads).toEqual([])
  })

  it('rejects when the lock record cannot be read for another reason', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    state.lockReads = [Object.assign(new Error('EIO: injected read failure'), { code: 'EIO' })]

    await expect(withFileLock(target, async () => {})).rejects.toMatchObject({ code: 'EIO' })
  })

  it('rejects when the takeover guard cannot be created', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: NO_SUCH_PID }))
    state.guardCreateFailure = Object.assign(new Error('EIO: injected guard failure'), { code: 'EIO' })

    await expect(withFileLock(target, async () => {})).rejects.toMatchObject({ code: 'EIO' })
  })

  it('rejects an invalid parent hierarchy before running the operation', async () => {
    const dir = await scratch()
    const parent = join(dir, 'not-a-directory')
    await writeFile(parent, 'occupied')
    let called = false

    await expect(withFileLock(join(parent, 'document'), async () => {
      called = true
    })).rejects.toThrow(/ENOENT|ENOTDIR|not a directory/i)
    expect(called).toBe(false)
  })

  it('waits for the caller-stated limit rather than the protocol default', async () => {
    // An operation whose work includes a network round trip legitimately holds
    // the lock far longer than the render-and-rename the default was sized
    // for. The limit is per call so one such operation cannot fail every other
    // writer of the same file, and a caller that states a short one still
    // fails fast.
    const dir = await scratch()
    const target = join(dir, 'document')
    let release = (): void => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    const holder = withFileLock(target, () => held)
    // The holder owns the lock once its lockfile exists; contending before
    // that would measure nothing.
    await waitForLock(`${target}.lock`)

    // Elapsed time is the assertion that distinguishes a honoured limit from
    // the ignored argument: without it the contender simply waits out the
    // protocol default and fails with the same message.
    const startedAt = Date.now()
    await expect(withFileLock(target, async () => 'impatient', { waitMs: 50 }))
      .rejects.toThrow(/timed out waiting for the writer lock/)
    expect(Date.now() - startedAt).toBeLessThan(1_000)

    const patient = withFileLock(target, async () => 'patient', { waitMs: 10_000 })
    release()
    await holder
    expect(await patient).toBe('patient')
  })
})
