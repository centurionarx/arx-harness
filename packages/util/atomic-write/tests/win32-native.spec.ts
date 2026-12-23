import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { expect, it } from 'vitest'
import { ensurePrivateDirectory, privateAccessViolation, withFileLock, writeFileAtomic } from '../src/index.ts'
import { processStartWin32 } from '../src/win32.ts'
import { holdAgainstRename } from './fixtures/win32-reader.ts'

/** Query owner and DACL independently from the production creation bindings. */
async function securityDescriptor(path: string): Promise<string> {
  const koffi = (await import('koffi')).default
  const security = koffi.load('advapi32.dll')
  const kernel = koffi.load('kernel32.dll')
  const query = security.func('int __stdcall GetFileSecurityW(const char16_t *path, uint32_t flags, void *descriptor, uint32_t size, _Out_ uint32_t *needed)') as (path: string, flags: number, buffer: Buffer | null, size: number, needed: [number]) => number
  const toString = security.func('int __stdcall ConvertSecurityDescriptorToStringSecurityDescriptorW(const void *descriptor, uint32_t revision, uint32_t flags, _Out_ void **text, _Out_ uint32_t *length)') as (buffer: Buffer, revision: number, flags: number, text: [bigint | null], length: [number]) => number
  const free = kernel.func('void * __stdcall LocalFree(void *pointer)') as (pointer: bigint | null) => bigint | null
  const size: [number] = [0]
  query(toNamespacedPath(path), 5, null, 0, size)
  expect(size[0]).toBeGreaterThan(0)
  const descriptor = Buffer.alloc(size[0])
  expect(query(toNamespacedPath(path), 5, descriptor, size[0], size)).toBe(1)
  const text: [bigint | null] = [null]
  const length: [number] = [0]
  expect(toString(descriptor, 1, 5, text, length)).toBe(1)
  try {
    return Buffer.from(koffi.view(text[0], (length[0] - 1) * 2)).toString('utf16le')
  } finally {
    expect(free(text[0])).toBeNull()
  }
}

it.runIf(process.platform === 'win32')('enforces native owner-only DACLs on replacement and new parents, without hardening existing parents', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arx-private-dacl-'))
  try {
    const initial = await securityDescriptor(root)
    const target = join(root, 'private', 'nested', 'settings.yaml')
    await writeFileAtomic(target, 'first', { mode: 0o600, dirMode: 0o700 })
    expect(await readFile(target, 'utf8')).toBe('first')
    const file = await securityDescriptor(target)
    const owner = /^O:(.+?)D:/.exec(file)![1]!
    expect(file).toBe(`O:${owner}D:P(A;;FA;;;${owner})`)
    for (const directory of [join(root, 'private'), join(root, 'private', 'nested')]) {
      expect(await securityDescriptor(directory)).toBe(`O:${owner}D:P(A;OICI;FA;;;${owner})`)
    }
    expect(await securityDescriptor(root)).toBe(initial)
    const wider = join(root, 'existing.yaml')
    await writeFile(wider, 'old')
    await writeFileAtomic(wider, 'replacement', { mode: 0o600, dirMode: 0o700 })
    expect(await readFile(wider, 'utf8')).toBe('replacement')
    expect(await securityDescriptor(wider)).toBe(file)
    expect(await securityDescriptor(root)).toBe(initial)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')('waits out a short-lived reader that denies delete sharing without replacing early', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arx-private-sharing-'))
  const target = join(root, 'credentials.yaml')
  let release: (() => void) | undefined
  try {
    await writeFileAtomic(target, 'old', { mode: 0o600 })
    release = await holdAgainstRename(target)
    const result = writeFileAtomic(target, 'replacement', { mode: 0o600 }).then(
      () => ({ ok: true }), (error: unknown) => ({ ok: false, error }),
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(await readFile(target, 'utf8')).toBe('old')
    release()
    expect(await result).toEqual({ ok: true })
    expect(await readFile(target, 'utf8')).toBe('replacement')
  } finally {
    release?.()
    await rm(root, { recursive: true, force: true })
  }
})

function icacls(path: string, ...change: string[]): void {
  execFileSync('icacls', [path, ...change], { stdio: 'pipe' })
}

async function violation(path: string): Promise<string | undefined> {
  return privateAccessViolation(path, await lstat(path), { posixOwner: true })
}

it.runIf(process.platform === 'win32')('accepts entries only the process user, SYSTEM and Administrators reach, and names any other allow entry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arx-private-access-'))
  const file = join(root, 'identity.key')
  const directory = join(root, 'state')
  try {
    await writeFile(file, 'key')
    await mkdir(directory)
    const atomic = join(directory, 'atomic.key')
    await writeFileAtomic(atomic, 'key', { mode: 0o600 })
    // A failure prints the entry's SDDL, which names the runner's actual owner and access entries.
    for (const path of [root, file, directory, atomic]) expect(await violation(path), await securityDescriptor(path)).toBeUndefined()
    icacls(file, '/grant', '*S-1-1-0:(R)')
    expect(await violation(file)).toMatch(/: allow entry for S-1-1-0 with access mask 0x[0-9a-f]{8}$/)
    icacls(file, '/remove:g', '*S-1-1-0')
    icacls(file, '/deny', '*S-1-1-0:(W)')
    expect(await violation(file), await securityDescriptor(file)).toBeUndefined()
    icacls(file, '/remove:d', '*S-1-1-0')
    icacls(directory, '/grant', '*S-1-5-32-545:(OI)(CI)(IO)(R)')
    expect(await violation(directory)).toMatch(/: allow entry for S-1-5-32-545 with access mask 0x[0-9a-f]{8}$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')('creates directories private under a parent whose entries other accounts inherit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arx-private-directory-'))
  try {
    icacls(root, '/grant', '*S-1-1-0:(OI)(CI)(R)')
    const initial = await securityDescriptor(root)
    const inherited = join(root, 'inherited')
    await mkdir(inherited, { mode: 0o700 })
    expect(await violation(inherited)).toMatch(/: allow entry for S-1-1-0 /)
    const directory = join(root, 'private', 'nested')
    await ensurePrivateDirectory(directory)
    for (const path of [join(root, 'private'), directory]) {
      const descriptor = await securityDescriptor(path)
      const owner = /^O:(.+?)D:/.exec(descriptor)![1]!
      expect(descriptor).toBe(`O:${owner}D:P(A;OICI;FA;;;${owner})`)
      expect(await violation(path)).toBeUndefined()
    }
    // An ordinary file created inside inherits the private entries.
    const file = join(directory, 'authority.jsonl')
    await writeFile(file, '', { mode: 0o600 })
    expect(await violation(file), await securityDescriptor(file)).toBeUndefined()
    // Neither the parent nor an existing directory is changed.
    await ensurePrivateDirectory(inherited)
    expect(await violation(inherited)).toMatch(/: allow entry for S-1-1-0 /)
    expect(await securityDescriptor(root)).toBe(initial)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')('reads a stable creation time per process that tells two processes apart', async () => {
  const own = await processStartWin32(process.pid)
  expect(own).toMatch(/^\d+$/)
  expect(await processStartWin32(process.pid)).toBe(own)
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try {
    await once(child, 'spawn')
    const other = await processStartWin32(child.pid!)
    expect(other).toMatch(/^\d+$/)
    expect(other).not.toBe(own)
  } finally {
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
})

it.runIf(process.platform === 'win32')('takes over a lock whose pid a process with another creation time holds, and keeps its own', async () => {
  const root = await mkdtemp(join(tmpdir(), 'arx-lock-reuse-'))
  try {
    const target = join(root, 'document')
    const lockPath = `${target}.lock`
    const own = await withFileLock(target, async () => JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>)
    expect(own.windowsStart).toBe(await processStartWin32(process.pid))
    // This test process stands in for the unrelated process that received the dead owner's pid.
    await writeFile(lockPath, `${JSON.stringify({ ...own, nonce: 'reused', windowsStart: '1' })}\n`)
    await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    const live = `${JSON.stringify({ ...own, nonce: 'live' })}\n`
    await writeFile(lockPath, live)
    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(lockPath, 'utf8')).toBe(live)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.runIf(process.platform === 'win32')('judges a lock at the pid of the protected System process, which refuses the signal check, by its creation time', async () => {
  const system = 4
  expect(() => process.kill(system, 0)).toThrow(expect.objectContaining({ code: 'EPERM' }))
  const start = await processStartWin32(system)
  // A CI runner is an administrator, which can read the creation time; a standard user usually cannot.
  if (process.env.CI === 'true') expect(start).toMatch(/^\d+$/)
  const root = await mkdtemp(join(tmpdir(), 'arx-lock-system-'))
  try {
    const target = join(root, 'document')
    const lockPath = `${target}.lock`
    const own = await withFileLock(target, async () => JSON.parse(await readFile(lockPath, 'utf8')) as Record<string, unknown>)
    const record = (windowsStart: string): string => `${JSON.stringify({ ...own, pid: system, nonce: 'system', windowsStart })}\n`
    const kept = record(start ?? '1')
    await writeFile(lockPath, kept)
    await expect(withFileLock(target, async () => {}, { waitMs: 50 })).rejects.toThrow(/timed out/)
    expect(await readFile(lockPath, 'utf8')).toBe(kept)
    if (start !== undefined) {
      await writeFile(lockPath, record('1'))
      await expect(withFileLock(target, async () => 'acquired')).resolves.toBe('acquired')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
