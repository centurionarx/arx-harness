import { Context, Service } from '@arx-ai/cordis'
import { mkdtemp, readFile, rm, realpath, writeFile } from 'node:fs/promises'
import * as fsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFileAtomic } from '@arx-ai/arx-atomic-write'
import Journal from '../src/index.ts'
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open) }
})
vi.mock('@arx-ai/arx-atomic-write', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@arx-ai/arx-atomic-write')>()
  return { ...actual, writeFileAtomic: vi.fn(actual.writeFileAtomic) }
})
let ctx: Context | undefined, root: string | undefined
afterEach(async () => { vi.restoreAllMocks(); await ctx?.fiber.dispose(); ctx = undefined; if (root !== undefined)
  await rm(root, { recursive: true, force: true }); root = undefined })
async function direct(path: string, initialize: boolean) {
  const context = new Context()
  try {
    await context.plugin({ name: 'journal-direct-config-fixture', async apply(child: Context) {
      const journal = new Journal(child, { root: path, allowInitialize: initialize })
      await (journal as unknown as {
        [Service.init]: () => Promise<void>
      })[Service.init]()
    } })
    return context
  }
  catch (error) {
    await context.fiber.dispose()
    throw error
  }
}
describe('native authority I/O failure boundaries', () => {
  it('supports minimal direct configuration and publishes the watermark through the retried replacement on win32', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'arx-journal-minimal-')))
    const path = join(root, 'authority')
    ctx = await direct(path, true)
    // Only the publication runs as win32: on another platform the startup access check would read a Windows ACL,
    // and the replacement would load a Windows DLL, so a plain write stands in for it there.
    const replace = vi.mocked(writeFileAtomic)
    replace.mockClear()
    if (process.platform !== 'win32')
      replace.mockImplementationOnce((path, content, { mode }) => writeFile(path, content, { mode }))
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      await ctx.identityAuthorityJournal.append(0, { operationId: 'fixture-platform', kind: 'owner', payload: {} })
    }
    finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(replace.mock.calls).toEqual([[join(path, 'watermark.json'), expect.stringContaining('"sequence":1') as string, { mode: 0o600 }]])
    await ctx.fiber.dispose()
    ctx = undefined
    ctx = await direct(path, false)
    expect((await ctx.identityAuthorityJournal.recordsAfter(0))[0]!.operationId).toBe('fixture-platform')
  })
  it('fails the append on win32 instead of recreating a removed authority root', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'arx-journal-removed-root-')))
    const path = join(root, 'authority')
    ctx = await direct(path, true)
    const replace = vi.mocked(writeFileAtomic)
    replace.mockClear()
    vi.mocked(fsPromises.lstat).mockRejectedValueOnce(Object.assign(new Error('fixture-removed-root'), { code: 'ENOENT' }))
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'win32' })
    try {
      await expect(ctx.identityAuthorityJournal.append(0, { operationId: 'fixture-removed-root', kind: 'owner', payload: {} }))
        .rejects.toMatchObject({ code: 'AUTHORITY_UNAVAILABLE' })
    }
    finally {
      Object.defineProperty(process, 'platform', platform)
    }
    expect(replace).not.toHaveBeenCalled()
  })
  it('flushes the authority directory after each watermark publication off win32', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'arx-journal-directory-flush-')))
    const path = join(root, 'authority'), native = vi.mocked(fsPromises.open).getMockImplementation()!
    ctx = await direct(path, true)
    // Each flush records the watermark it makes durable, so a flush before the rename would record the genesis head.
    const flushed: unknown[] = []
    const directory = { sync: vi.fn(async () => { flushed.push(JSON.parse(await readFile(join(path, 'watermark.json'), 'utf8'))) }),
      close: vi.fn(async () => { }) }
    vi.mocked(fsPromises.open).mockImplementation(async (...args) => String(args[0]) === path
      ? directory as unknown as Awaited<ReturnType<typeof fsPromises.open>>
      : native(...args))
    // The directory handle is a stub, so the POSIX flush branch runs on every platform, Windows included.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'linux' })
    try {
      await ctx.identityAuthorityJournal.append(0, { operationId: 'fixture-directory-flush', kind: 'owner', payload: {} })
    }
    finally {
      Object.defineProperty(process, 'platform', platform)
      vi.mocked(fsPromises.open).mockImplementation(native)
    }
    expect(flushed).toMatchObject([{ sequence: 1 }])
    expect(directory.close).toHaveBeenCalledOnce()
    expect(ctx.identityAuthorityJournal.head.sequence).toBe(1)
  })
  it('propagates native lstat failure rather than treating it as absent authority', async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'arx-journal-native-failure-')))
    const path = join(root, 'authority'), native = vi.mocked(fsPromises.lstat).getMockImplementation()!
    vi.mocked(fsPromises.lstat).mockImplementation(async (...args) => {
      if (String(args[0]) === join(path, 'authority.jsonl'))
        throw Object.assign(new Error('fixture-native-io-failure'), { code: 'EACCES' })
      return native(...args)
    })
    await expect(direct(path, true)).rejects.toMatchObject({ code: 'EACCES' })
  })
})
