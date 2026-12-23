import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { acquireFileLease, FileLockHeldError, withFileLock, writeFileAtomic } from '../src/index.ts'

const state = vi.hoisted(() => ({
  lockCreateEPERMFailures: 0,
  guardCreateFailure: undefined as Error | undefined,
  /** Fails only the next takeover guard create. */
  guardCreateFailureOnce: undefined as Error | undefined,
  lockWriteFailure: undefined as Error | undefined,
  lockCloseFailure: undefined as Error | undefined,
  /** Holds the next lock create's close until it resolves, as a scanner that inspects a new file does. */
  lockCloseGate: undefined as Promise<void> | undefined,
  lockRemoveFailure: undefined as Error | undefined,
  selfStatus: undefined as string | Error | undefined,
  /** Results for the next reads of a `.lock` path, consumed in order before the real file; a function runs at its read. */
  lockReads: [] as (string | Error | (() => Promise<string>))[],
  /** Replaces the stat line of every other process read from /proc. */
  procStat: undefined as string | Error | undefined,
  selfStatFailure: undefined as Error | undefined,
  bootIdFailure: undefined as Error | undefined,
  readlinks: new Map<string, string | Error>(),
  /** The /proc entries read through `node:fs/promises`, in order. */
  awaitedProcReads: [] as string[],
  /** Windows creation times by pid; a pid without an entry reads natively on a Windows host and as unreadable elsewhere. */
  windowsStarts: new Map<number, string | undefined>(),
  /** The host's own platform, which a test's simulated platform does not change. */
  hostPlatform: process.platform,
}))

vi.mock('../src/win32.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/win32.ts')>()
  return {
    ...actual,
    processStartWin32: async (pid: number) => {
      if (state.windowsStarts.has(pid)) return state.windowsStarts.get(pid)
      return state.hostPlatform === 'win32' ? actual.processStartWin32(pid) : undefined
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    open: (async (path: unknown, flags?: unknown, ...rest: never[]) => {
      const name = String(path)
      if (flags === 'wx' && name.endsWith('.lock') && state.lockCreateEPERMFailures > 0) {
        state.lockCreateEPERMFailures -= 1
        throw Object.assign(new Error('EPERM: injected exclusive-create failure'), { code: 'EPERM' })
      }
      if (flags === 'wx' && name.includes('.takeover-') && state.guardCreateFailure !== undefined) throw state.guardCreateFailure
      const onceFailure = state.guardCreateFailureOnce
      if (flags === 'wx' && name.includes('.takeover-') && onceFailure !== undefined) {
        state.guardCreateFailureOnce = undefined
        throw onceFailure
      }
      const handle = await (actual.open as (path: unknown, flags?: unknown, ...args: never[]) => Promise<FileHandle>)(path, flags, ...rest)
      const failure = state.lockWriteFailure
      if (flags === 'wx' && name.endsWith('.lock') && failure !== undefined) {
        state.lockWriteFailure = undefined
        handle.writeFile = async () => { throw failure }
      }
      const gate = state.lockCloseGate
      if (flags === 'wx' && name.endsWith('.lock') && gate !== undefined) {
        state.lockCloseGate = undefined
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await gate
          await close()
        }
      }
      const closeFailure = state.lockCloseFailure
      if (flags === 'wx' && name.endsWith('.lock') && closeFailure !== undefined) {
        state.lockCloseFailure = undefined
        const close = handle.close.bind(handle)
        handle.close = async () => {
          await close()
          throw closeFailure
        }
      }
      return handle
    }) as typeof actual.open,
    rm: (async (path: unknown, ...rest: never[]) => {
      if (String(path).endsWith('.lock') && state.lockRemoveFailure !== undefined) throw state.lockRemoveFailure
      return (actual.rm as (path: unknown, ...args: never[]) => Promise<void>)(path, ...rest)
    }) as typeof actual.rm,
    readFile: (async (path: unknown, ...rest: never[]) => {
      const name = String(path)
      const next = name.endsWith('.lock') ? state.lockReads.shift() : undefined
      const injected = typeof next === 'function' ? await next() : next
      if (injected instanceof Error) throw injected
      if (injected !== undefined) return injected
      if (name.startsWith('/proc/')) state.awaitedProcReads.push(name)
      if (state.procStat !== undefined && /^\/proc\/\d+\/stat$/.test(name)) {
        if (state.procStat instanceof Error) throw state.procStat
        return state.procStat
      }
      return (actual.readFile as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readFile,
    readlink: (async (path: unknown, ...rest: never[]) => {
      const name = String(path)
      if (name.startsWith('/proc/')) state.awaitedProcReads.push(name)
      return (actual.readlink as (path: unknown, ...args: never[]) => Promise<unknown>)(path, ...rest)
    }) as typeof actual.readlink,
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((path: unknown, ...rest: never[]) => {
      const name = String(path)
      if (name === '/proc/self/stat' && state.selfStatFailure !== undefined) throw state.selfStatFailure
      if (name === '/proc/self/status' && state.selfStatus instanceof Error) throw state.selfStatus
      if (name === '/proc/self/status' && state.selfStatus !== undefined) return state.selfStatus
      if (name === '/proc/sys/kernel/random/boot_id' && state.bootIdFailure !== undefined) throw state.bootIdFailure
      return (actual.readFileSync as (path: unknown, ...args: never[]) => unknown)(path, ...rest)
    }) as typeof actual.readFileSync,
    readlinkSync: ((path: unknown, ...rest: never[]) => {
      const injected = state.readlinks.get(String(path))
      if (injected instanceof Error) throw injected
      if (injected !== undefined) return injected
      return (actual.readlinkSync as (path: unknown, ...args: never[]) => unknown)(path, ...rest)
    }) as typeof actual.readlinkSync,
  }
})

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

afterEach(() => {
  state.lockCreateEPERMFailures = 0
  state.guardCreateFailure = undefined
  state.guardCreateFailureOnce = undefined
  state.lockWriteFailure = undefined
  state.lockCloseFailure = undefined
  state.lockCloseGate = undefined
  state.lockRemoveFailure = undefined
  state.selfStatus = undefined
  state.lockReads = []
  state.procStat = undefined
  state.selfStatFailure = undefined
  state.bootIdFailure = undefined
  state.readlinks.clear()
  state.awaitedProcReads = []
  state.windowsStarts.clear()
  Object.defineProperty(process, 'platform', originalPlatform)
  vi.restoreAllMocks()
})

function platform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...originalPlatform, value })
}

async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'arx-atomic-write-'))
}

/** Wait until the lock at `lockPath` holds a complete record, which ends in a newline. */
async function waitForRecord(lockPath: string): Promise<void> {
  while (!(await readFile(lockPath, 'utf8').catch(() => '')).endsWith('\n')) {
    await new Promise(resolve => setTimeout(resolve, 2))
  }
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
    child.once('error', reject)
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

/** The record this process writes into a lock it takes, as parsed JSON. */
async function ownRecord(): Promise<Record<string, unknown>> {
  const target = join(await scratch(), 'document')
  return withFileLock(target, async () => JSON.parse(await readFile(`${target}.lock`, 'utf8')) as Record<string, unknown>)
}

/** A lock record that matches this process's own except for `fields`, with a fresh nonce. */
async function lockRecord(fields: Record<string, unknown>): Promise<string> {
  const nonce = createHash('sha256').update(String(Math.random())).digest('hex').slice(0, 16)
  return `${JSON.stringify({ ...await ownRecord(), nonce, ...fields })}\n`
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
    ['JSON null', async () => 'null\n'],
    ['an invalid pid', async () => lockRecord({ pid: -1 })],
    ['a missing host', async () => lockRecord({ pid: NO_SUCH_PID, host: undefined })],
    ['another platform', async () => lockRecord({ pid: NO_SUCH_PID, platform: process.platform === 'win32' ? 'linux' : 'win32' })],
    ['a missing platform', async () => lockRecord({ pid: NO_SUCH_PID, platform: undefined })],
    ['a non-numeric boot time', async () => lockRecord({ pid: NO_SUCH_PID, bootTime: 'boot' })],
    ['a non-string namespace', async () => lockRecord({ pid: NO_SUCH_PID, pidNamespace: 7 })],
    ['a non-string Windows start', async () => lockRecord({ pid: NO_SUCH_PID, windowsStart: 7 })],
  ])('keeps a lock whose record comes from %s', async (_source, record) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await record()
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux').each([
    ['another kernel boot', { bootId: 'another-boot' }],
    ['no boot id', { bootId: null }],
    ['another PID namespace', { pidNamespace: 'pid:[1]' }],
    ['no PID namespace', { pidNamespace: null }],
    ['another time namespace', { timeNamespace: 'time:[1]' }],
  ])('keeps a dead-pid lock from %s on Linux', async (_source, fields) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID, ...fields })
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux').each([
    ['its /proc belongs to an ancestor PID namespace', () => { state.selfStatus = `Name:\tnode\nNSpid:\t${process.pid}\t7\n` }],
    ['its /proc names another process as itself', () => { state.selfStatus = 'Name:\tnode\nNSpid:\t1\n' }],
    ['its kernel reports no NSpid', () => { state.selfStatus = 'Name:\tnode\n' }],
    ['it cannot read its own status', () => { state.selfStatus = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }],
    ['it has no PID namespace link', () => { state.readlinks.set('/proc/self/ns/pid', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })) }],
    ['its own stat is unreadable', () => { state.selfStatFailure = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }],
    ['its boot id is unreadable', () => { state.bootIdFailure = Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }],
  ])('judges no Linux lock gone when %s', async (_condition, inject) => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, content)
    inject()

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('judges no Linux lock gone when neither side has a PID namespace link', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID, pidNamespace: null })
    await writeFile(`${target}.lock`, content)
    state.readlinks.set('/proc/self/ns/pid', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('takes over a dead owner when neither side has a time namespace link', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: NO_SUCH_PID, timeNamespace: null }))
    state.readlinks.set('/proc/self/ns/time', Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it.each([
    ['whose owner another user runs outside Windows', 'darwin', 'EPERM'],
    ['whose signal check fails with another error', 'win32', 'EINVAL'],
  ] as const)('keeps a lock %s', async (_case, simulated, code) => {
    platform(simulated)
    // Another creation time at the pid: reading it after a Windows error other than EPERM would take the lock over.
    state.windowsStarts.set(NO_SUCH_PID, '2')
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID, windowsStart: '1' })
    await writeFile(`${target}.lock`, content)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error(`${code}: injected signal check failure`), { code })
    })

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(kill).toHaveBeenCalledWith(NO_SUCH_PID, 0)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('keeps a live Linux owner whose record has no start time', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: process.pid, start: null })
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it.skipIf(process.platform !== 'linux')('takes over a lock whose pid a later process reuses', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    // This test process stands in for the unrelated process that received the dead owner's pid.
    await writeFile(`${target}.lock`, await lockRecord({ pid: process.pid, start: '1' }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it.skipIf(process.platform !== 'linux')('takes over a lock whose owner is a zombie', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: process.pid }))
    const stat = await readFile('/proc/self/stat', 'utf8')
    const name = stat.lastIndexOf(')')
    state.procStat = `${stat.slice(0, name + 2)}Z${stat.slice(name + 3)}`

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

  it('takes over a dead owner outside Linux when its boot time matches', async () => {
    platform('darwin')
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: NO_SUCH_PID }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it('keeps a dead owner outside Linux when its boot time differs', async () => {
    platform('darwin')
    const dir = await scratch()
    const target = join(dir, 'document')
    const own = await ownRecord()
    const content = await lockRecord({ pid: NO_SUCH_PID, bootTime: (own.bootTime as number) - 120 })
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('keeps a live owner on macOS, where a reused pid cannot be told apart', async () => {
    platform('darwin')
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: process.pid })
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('records its own Windows creation time on Windows and none elsewhere', async () => {
    state.windowsStarts.set(process.pid, '5')
    platform('darwin')
    expect(await ownRecord()).toMatchObject({ windowsStart: null })
    platform('win32')
    expect(await ownRecord()).toMatchObject({ windowsStart: '5' })
  })

  it('takes over a Windows lock whose pid a process with another creation time reuses', async () => {
    platform('win32')
    // This test process stands in for the unrelated process that received the dead owner's pid.
    state.windowsStarts.set(process.pid, '2')
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: process.pid, windowsStart: '1' }))

    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it.each([
    ['another creation time', '1', '2', 'taken over'],
    ['the same creation time', '1', '1', 'kept'],
    ['no recorded creation time', null, '2', 'kept'],
    ['an unreadable creation time', '1', undefined, 'kept'],
  ])('judges a Windows owner whose pid it may not signal by %s', async (_case, recorded, current, outcome) => {
    platform('win32')
    const pid = 4328
    state.windowsStarts.set(pid, current)
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid, windowsStart: recorded })
    await writeFile(`${target}.lock`, content)
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('EPERM: a SYSTEM process holds the pid'), { code: 'EPERM' })
    })

    const lock = withFileLock(target, async () => 'acquired', { waitMs: 50 })
    if (outcome === 'taken over') await expect(lock).resolves.toBe('acquired')
    else {
      await expect(lock).rejects.toThrow(/timed out/)
      expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
    }
    expect(kill).toHaveBeenCalledWith(pid, 0)
  })

  it.each([
    ['the same creation time', '2', '2'],
    ['no recorded creation time', null, '2'],
    ['a release that recorded none', undefined, '2'],
    ['an unreadable current creation time', '1', undefined],
  ])('keeps a live Windows owner with %s', async (_case, recorded, current) => {
    platform('win32')
    state.windowsStarts.set(process.pid, current)
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: process.pid, windowsStart: recorded })
    await writeFile(`${target}.lock`, content)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('removes a lock whose record could not be written and keeps the write error', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    state.lockWriteFailure = Object.assign(new Error('ENOSPC: injected full disk'), { code: 'ENOSPC' })

    await expect(withFileLock(target, async () => {})).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(await readdir(dir)).toEqual([])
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
    await writeFile(`${target}.lock`, 'holder\n')
    state.lockReads = [
      Object.assign(new Error('ENOENT: injected'), { code: 'ENOENT' }),
      Object.assign(new Error('EPERM: injected pending deletion'), { code: 'EPERM' }),
    ]
    // Release only after both injected reads were consumed, however slow each contention round is.
    const release = setInterval(() => {
      if (state.lockReads.length === 0) void rm(`${target}.lock`, { force: true })
    }, 5)

    try {
      await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    } finally {
      clearInterval(release)
    }
    expect(state.lockReads).toEqual([])
  })

  it('backs off on a lock record it cannot read and reports the failure at the deadline', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    const failure = Object.assign(new Error('EACCES: injected read failure'), { code: 'EACCES' })
    state.lockReads = Array.from({ length: 1000 }, () => failure)

    const rejection = await withFileLock(target, async () => {}, { waitMs: 100 }).catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toMatch(/timed out/)
    expect((rejection as Error).cause).toBe(failure)
  })

  it('backs off when the takeover guard cannot be created and reports the failure at the deadline', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, content)
    const failure = Object.assign(new Error('EIO: injected guard failure'), { code: 'EIO' })
    state.guardCreateFailure = failure

    const rejection = await withFileLock(target, async () => {}, { waitMs: 100 }).catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(Error)
    expect((rejection as Error).message).toMatch(/timed out/)
    expect((rejection as Error).cause).toBe(failure)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })

  it('removes a lock whose record close fails and keeps the close error', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    state.lockCloseFailure = Object.assign(new Error('EDQUOT: injected quota at close'), { code: 'EDQUOT' })

    await expect(withFileLock(target, async () => {})).rejects.toMatchObject({ code: 'EDQUOT' })
    expect(await readdir(dir)).toEqual([])
  })

  it('keeps the write error and warns when the failed record cannot be removed', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    state.lockWriteFailure = Object.assign(new Error('ENOSPC: injected full disk'), { code: 'ENOSPC' })
    state.lockRemoveFailure = Object.assign(new Error('EIO: injected removal failure'), { code: 'EIO' })
    const warning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {})

    await expect(withFileLock(target, async () => {})).rejects.toMatchObject({ code: 'ENOSPC' })
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'), expect.objectContaining({ code: 'ATOMIC_WRITE_CLEANUP_FAILED' }))
    state.lockRemoveFailure = undefined
    expect(await readdir(dir)).toEqual(['document.lock'])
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

describe('acquireFileLease', () => {
  it('holds the writer lock across operations until released', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)

    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out waiting for the writer lock/)
    await lease.release()
    expect(await readdir(dir)).toEqual([])
    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
  })

  it.skipIf(process.platform !== 'linux')('records its Linux identity without awaiting a /proc read', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    const record = JSON.parse(await readFile(`${target}.lock`, 'utf8')) as Record<string, unknown>
    await lease.release()

    const bootId = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
    const pidNamespace = await readlink('/proc/self/ns/pid')
    // Kernels before 5.6 have no time namespace link; the record then carries null.
    const timeNamespace = await readlink('/proc/self/ns/time').catch(() => null)
    expect(record).toMatchObject({ pid: process.pid, bootId, pidNamespace, timeNamespace })
    expect(record.start).toMatch(/^\d+$/)
    // This test's own three reads; the acquisition awaits none.
    expect(state.awaitedProcReads).toEqual(['/proc/sys/kernel/random/boot_id', '/proc/self/ns/pid', '/proc/self/ns/time'])
  })

  it('leaves a lock record that another writer created after the lease lost its own', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    const other = await lockRecord({ pid: NO_SUCH_PID })
    await rm(`${target}.lock`)
    await writeFile(`${target}.lock`, other)

    await lease.release()
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(other)
  })

  it('names this process as the holder of a lease it still holds', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    await expect(acquireFileLease(target)).rejects.toMatchObject({
      name: 'FileLockHeldError', holder: { pid: process.pid, host: hostname(), thisProcess: true },
    })
    await lease.release()
    const next = await acquireFileLease(target)
    await next.release()
  })

  it('names this process as the holder of a lease it is still creating', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    let finishClose = (): void => {}
    state.lockCloseGate = new Promise<void>((resolve) => { finishClose = resolve })
    const creating = acquireFileLease(target)
    // The record is complete on disk while its creator's close is still pending.
    await waitForRecord(`${target}.lock`)

    await expect(acquireFileLease(target)).rejects.toMatchObject({ holder: { pid: process.pid, thisProcess: true } })
    finishClose()
    const lease = await creating
    await lease.release()
    expect(await readdir(dir)).toEqual([])
  })

  it('counts only leases as this process\'s, not a writer lock it holds', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    let finish = (): void => {}
    const gate = new Promise<void>((resolve) => { finish = resolve })
    const holding = withFileLock(target, () => gate)
    await waitForRecord(`${target}.lock`)

    await expect(acquireFileLease(target)).rejects.toMatchObject({ holder: { pid: process.pid, thisProcess: false } })
    finish()
    await holding
    expect(await readdir(dir)).toEqual([])
  })

  it('forgets the record of a failed lease create whose cleanup also failed', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    state.lockCloseFailure = Object.assign(new Error('EDQUOT: injected quota failure'), { code: 'EDQUOT' })
    state.lockRemoveFailure = Object.assign(new Error('EIO: injected removal failure'), { code: 'EIO' })
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {})
    await expect(acquireFileLease(target)).rejects.toMatchObject({ code: 'EDQUOT' })
    state.lockRemoveFailure = undefined

    // The complete record left behind belongs to no lease, so the next contender names no lease of this process.
    await expect(acquireFileLease(target)).rejects.toMatchObject({ holder: { pid: process.pid, thisProcess: false } })
    await rm(`${target}.lock`)
  })

  it('names this process as the holder of a lease whose release failed', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    const failure = Object.assign(new Error('EACCES: injected removal failure'), { code: 'EACCES' })
    state.lockRemoveFailure = failure
    await expect(lease.release()).rejects.toBe(failure)
    state.lockRemoveFailure = undefined

    await expect(acquireFileLease(target)).rejects.toMatchObject({ holder: { pid: process.pid, thisProcess: true } })
    await lease.release()
    expect(await readdir(dir)).toEqual([])
  })

  it('takes a lock that a lease of this process released while its owner was judged', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    const record = await readFile(`${target}.lock`, 'utf8')
    // The takeover check reads the record, then the contender reads it again and the lease releases it before the
    // contender's check of the owner ends.
    state.lockReads = [record, async () => {
      await lease.release()
      return record
    }]

    const next = await acquireFileLease(target)
    expect(state.lockReads).toEqual([])
    expect(await readFile(`${target}.lock`, 'utf8')).not.toBe(record)
    await next.release()
    expect(await readdir(dir)).toEqual([])
  })

  it('refuses with the record it observed when the lock cannot be read again', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const holder = await holdLockInChild(target)
    try {
      const record = await readFile(`${target}.lock`, 'utf8')
      state.lockReads = [record, record, Object.assign(new Error('EBUSY: injected sharing violation'), { code: 'EBUSY' })]

      await expect(acquireFileLease(target)).rejects.toMatchObject({
        name: 'FileLockHeldError', holder: { pid: holder.pid, thisProcess: false },
      })
      expect(state.lockReads).toEqual([])
    } finally {
      await crash(holder)
    }
  })

  it('retries a sharing violation while it releases a lease on Windows', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    platform('win32')
    state.lockReads = [Object.assign(new Error('EBUSY: injected sharing violation'), { code: 'EBUSY' })]

    await lease.release()
    expect(state.lockReads).toEqual([])
    expect(await readdir(dir)).toEqual([])
  })

  it('keeps the lock when its removal keeps failing with EPERM until the wait ends on Windows', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    platform('win32')
    const failure = Object.assign(new Error('EPERM: injected removal failure'), { code: 'EPERM' })
    state.lockRemoveFailure = failure
    const startedAt = Date.now()

    await expect(lease.release()).rejects.toBe(failure)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000)
    state.lockRemoveFailure = undefined
    expect(await readdir(dir)).toEqual(['document.lock'])
    await lease.release()
    expect(await readdir(dir)).toEqual([])
  })

  it('rejects an EPERM removal outside Windows at once', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    platform('linux')
    const failure = Object.assign(new Error('EPERM: injected removal failure'), { code: 'EPERM' })
    state.lockRemoveFailure = failure
    const startedAt = Date.now()

    await expect(lease.release()).rejects.toBe(failure)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    state.lockRemoveFailure = undefined
    await lease.release()
  })

  it('rejects a release failure that is not a sharing violation at once', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const lease = await acquireFileLease(target)
    const failure = Object.assign(new Error('EACCES: injected read failure'), { code: 'EACCES' })
    state.lockReads = [failure]
    const startedAt = Date.now()

    await expect(lease.release()).rejects.toBe(failure)
    expect(Date.now() - startedAt).toBeLessThan(1_000)
    await lease.release()
    expect(await readdir(dir)).toEqual([])
  })

  it('refuses at once a lock that a live writer in another process holds', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const holder = await holdLockInChild(target)
    try {
      const record = await readFile(`${target}.lock`, 'utf8')
      const startedAt = Date.now()
      const rejection = await acquireFileLease(target).catch((error: unknown) => error)

      expect(rejection).toBeInstanceOf(FileLockHeldError)
      expect(rejection).toMatchObject({
        name: 'FileLockHeldError',
        lockPath: `${target}.lock`,
        holder: { pid: holder.pid, host: hostname(), thisProcess: false },
      })
      expect((rejection as Error).message).toBe(`atomic-write: the writer lock at ${target}.lock is held by process ${String(holder.pid)} on host "${hostname()}"`)
      expect(Date.now() - startedAt).toBeLessThan(1_000)
      expect(await readFile(`${target}.lock`, 'utf8')).toBe(record)
    } finally {
      await crash(holder)
    }
  })

  it('takes over the lock of a writer that died while holding it', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await crash(await holdLockInChild(target))

    const lease = await acquireFileLease(target)
    expect(JSON.parse(await readFile(`${target}.lock`, 'utf8'))).toMatchObject({ pid: process.pid })
    await lease.release()
  })

  it('refuses a lock whose record it cannot judge without naming a holder', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')

    await expect(acquireFileLease(target)).rejects.toMatchObject({ name: 'FileLockHeldError', holder: undefined })
    await expect(acquireFileLease(target)).rejects.toThrow(/is held by a process whose record is unreadable/)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe('holder\n')
  })

  it('retries a lock that disappears or is pending deletion instead of naming it held', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    const gone = Object.assign(new Error('ENOENT: injected'), { code: 'ENOENT' })
    const pending = Object.assign(new Error('EPERM: injected pending deletion'), { code: 'EPERM' })
    // The takeover check and the holder check each read the record once per round.
    state.lockReads = [gone, gone, pending, pending]
    const release = setInterval(() => {
      if (state.lockReads.length === 0) void rm(`${target}.lock`, { force: true })
    }, 5)

    try {
      const lease = await acquireFileLease(target)
      await lease.release()
    } finally {
      clearInterval(release)
    }
    expect(state.lockReads).toEqual([])
  })

  it('retries the takeover of a dead owner that failed once instead of naming it held', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, await lockRecord({ pid: NO_SUCH_PID }))
    state.guardCreateFailureOnce = Object.assign(new Error('EBUSY: injected guard failure'), { code: 'EBUSY' })

    const lease = await acquireFileLease(target)
    expect(state.guardCreateFailureOnce).toBeUndefined()
    expect(JSON.parse(await readFile(`${target}.lock`, 'utf8'))).toMatchObject({ pid: process.pid })
    await lease.release()
  })

  it('takes over a dead owner whose takeover guard a dead contender left behind', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const record = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, record)
    await writeFile(guardFor(`${target}.lock`, record), await lockRecord({ pid: NO_SUCH_PID }))

    const lease = await acquireFileLease(target)
    expect(await readdir(dir)).toEqual(['document.lock'])
    await lease.release()
  })

  it('waits out a lock record it cannot read and then names it held with the read failure as the cause', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    await writeFile(`${target}.lock`, 'holder\n')
    const failure = Object.assign(new Error('EBUSY: injected sharing violation'), { code: 'EBUSY' })
    state.lockReads = Array.from({ length: 1000 }, () => failure)
    const startedAt = Date.now()

    const rejection = await acquireFileLease(target).catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(FileLockHeldError)
    expect(rejection).toMatchObject({ holder: undefined })
    expect((rejection as Error).cause).toBe(failure)
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_000)
  })

  it('names the failed takeover of a dead owner as the cause of the refusal', async () => {
    const dir = await scratch()
    const target = join(dir, 'document')
    const content = await lockRecord({ pid: NO_SUCH_PID })
    await writeFile(`${target}.lock`, content)
    const failure = Object.assign(new Error('EIO: injected guard failure'), { code: 'EIO' })
    state.guardCreateFailure = failure

    const rejection = await acquireFileLease(target).catch((error: unknown) => error)
    expect(rejection).toBeInstanceOf(FileLockHeldError)
    expect(rejection).toMatchObject({ holder: { pid: NO_SUCH_PID, host: hostname() } })
    expect((rejection as Error).cause).toBe(failure)
    expect(await readFile(`${target}.lock`, 'utf8')).toBe(content)
  })
})
