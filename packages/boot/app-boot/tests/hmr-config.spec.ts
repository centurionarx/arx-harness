import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@arx-ai/cordis'
import Hmr from '@arx-ai/cordis-plugin-hmr'
import Loader from '@arx-ai/cordis-plugin-loader'
import Timer from '@arx-ai/cordis-plugin-timer'
import { describe, expect, it, vi } from 'vitest'

async function bootHmr(dir: string, root: string[] = [], usePolling?: boolean, extra: Partial<Hmr.Config> = {}): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(dir).href + '/'
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, {
    root,
    ignored: [],
    debounce: 0,
    ...usePolling === undefined ? {} : { usePolling },
    ...extra,
  })
  return ctx
}

/**
 * Chokidar options under which the native watcher takes its baseline and then
 * never compares again, so only the exact-path poll can report a change.
 */
const SILENT_NATIVE_WATCHER: Partial<Hmr.Config> = { usePolling: true, interval: 2 ** 30, binaryInterval: 2 ** 30 }

/**
 * Record each refresh as the config content it read, or `missing`.
 * @param filename - Config path the refresh reads.
 * @param observed - List the refresh appends to.
 * @returns the refresh callback.
 */
function recordContent(filename: string, observed: string[]): () => void {
  return () => {
    try {
      observed.push(readFileSync(filename, 'utf8'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      observed.push('missing')
    }
  }
}

async function eventually(test: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('HMR exact config paths', () => {
  it('reports add, same-stat rewrite, atomic replace, and unlink the native watcher misses', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir, [], undefined, { ...SILENT_NATIVE_WATCHER, configPollInterval: 200 })
    const observed: string[] = []
    try {
      await ctx.hmr.registerConfig(filename, recordContent(filename, observed))
      writeFileSync(filename, 'one', { flag: 'wx' })
      await eventually(() => observed.includes('one'), 'the exact poll did not report creation')

      // Same inode, size, and mtime: only the content digest differs.
      const pinned = new Date('2026-01-01T00:00:00Z')
      const beforePin = observed.length
      utimesSync(filename, pinned, pinned)
      // The pinned mtime is itself a change; wait until the poll reports it.
      await eventually(() => observed.length > beforePin, 'the exact poll did not report the pinned mtime')
      writeFileSync(filename, 'two')
      utimesSync(filename, pinned, pinned)
      await eventually(() => observed.includes('two'), 'the exact poll did not report a same-stat rewrite')

      writeFileSync(`${filename}.next`, 'three')
      renameSync(`${filename}.next`, filename)
      await eventually(() => observed.includes('three'), 'the exact poll did not report an atomic replace')

      unlinkSync(filename)
      await eventually(() => observed.includes('missing'), 'the exact poll did not report removal')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports creation under a missing parent and uses the 500 ms default poll', { timeout: 20_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(root, 'later', 'plugins.yml')
    const ctx = await bootHmr(root, [], undefined, SILENT_NATIVE_WATCHER)
    const observed: string[] = []
    try {
      await ctx.hmr.registerConfig(filename, recordContent(filename, observed))
      mkdirSync(join(root, 'later'))
      writeFileSync(filename, 'created')
      const started = Date.now()
      await eventually(() => observed.includes('created'), 'the default exact poll did not report creation')
      expect(Date.now() - started).toBeLessThan(2_500)
    } finally {
      await ctx.fiber.dispose()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('stops the exact poll when its registration is disposed', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir, [], undefined, { ...SILENT_NATIVE_WATCHER, configPollInterval: 20 })
    const observed: string[] = []
    try {
      const dispose = await ctx.hmr.registerConfig(filename, recordContent(filename, observed))
      await dispose()
      writeFileSync(filename, 'after disposal')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(observed).toEqual([])
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('leaves no poll behind when the registering context is disposed during registration', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir, [], undefined, { ...SILENT_NATIVE_WATCHER, configPollInterval: 20 })
    let refreshes = 0
    const registered = Promise.withResolvers<unknown>()
    try {
      const started = Promise.withResolvers<undefined>()
      const fork = ctx.plugin((child: Context) => {
        child.get('hmr')!.registerConfig(filename, () => { refreshes += 1 }).then(registered.resolve, registered.resolve)
        started.resolve(undefined)
      })
      // The registration's next step is a filesystem stat, which settles in a
      // later event-loop turn than these microtasks, so the effect is rejected.
      await started.promise
      await fork.dispose()
      expect((await registered.promise as { code?: string } | undefined)?.code).toBe('INACTIVE_EFFECT')
      writeFileSync(filename, 'after disposal')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(refreshes).toBe(0)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('stops every exact poll when the HMR service is disposed', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(dir).href + '/'
    await ctx.plugin(Loader)
    await ctx.plugin(Timer)
    const hmr = await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0, ...SILENT_NATIVE_WATCHER, configPollInterval: 20 })
    let refreshes = 0
    try {
      await ctx.hmr.registerConfig(filename, () => { refreshes += 1 })
      await hmr.dispose()
      writeFileSync(filename, 'after service disposal')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(refreshes).toBe(0)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('admits one of two concurrent registrations of the same path', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir)
    try {
      const results = await Promise.allSettled([
        ctx.hmr.registerConfig(filename, () => {}),
        ctx.hmr.registerConfig(filename, () => {}),
      ])
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled', 'rejected'])
      const rejected = results.find(result => result.status === 'rejected')
      expect(String(rejected?.reason)).toContain('config path already registered')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects a poll interval outside 1 ms to the largest Node timer delay', () => {
    expect(() => Hmr.Config({ root: [], ignored: [], debounce: 0, configPollInterval: 0 })).toThrow()
    expect(() => Hmr.Config({ root: [], ignored: [], debounce: 0, configPollInterval: 2 ** 31 })).toThrow()
  })

  it('hashes a small config file under the largest digest limit', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir, [], undefined, {
      ...SILENT_NATIVE_WATCHER, configPollInterval: 200, configHashLimit: Number.MAX_SAFE_INTEGER,
    })
    const observed: string[] = []
    const pinned = new Date('2026-01-01T00:00:00Z')
    writeFileSync(filename, 'small')
    utimesSync(filename, pinned, pinned)
    try {
      await ctx.hmr.registerConfig(filename, recordContent(filename, observed))
      // Same inode, size, and mtime as the registration's baseline: only the digest differs.
      writeFileSync(filename, 'SMALL')
      utimesSync(filename, pinned, pinned)
      await eventually(() => observed.includes('SMALL'), 'the exact poll did not report a same-stat rewrite under the largest digest limit')
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('compares a config file above the digest limit by metadata only', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-poll-'))
    const filename = join(dir, 'plugins.yml')
    writeFileSync(filename, 'four')
    const ctx = await bootHmr(dir, [], undefined, { ...SILENT_NATIVE_WATCHER, configPollInterval: 20, configHashLimit: 3 })
    const observed: string[] = []
    try {
      await ctx.hmr.registerConfig(filename, recordContent(filename, observed))
      await eventually(() => observed.includes('four'), 'the initial scan did not report the existing file')
      const pinned = new Date('2026-01-01T00:00:00Z')
      const beforePin = observed.length
      utimesSync(filename, pinned, pinned)
      await eventually(() => observed.length > beforePin, 'the exact poll did not report the pinned mtime')
      const beforeRewrite = observed.length
      writeFileSync(filename, 'five')
      utimesSync(filename, pinned, pinned)
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(observed.length).toBe(beforeRewrite)
    } finally {
      await ctx.fiber.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('observes module changes when its watch base is a filesystem alias', { timeout: 30_000 }, async () => {
    const target = mkdtempSync(join(tmpdir(), 'arx-hmr-module-canonical-'))
    const alias = `${target}-alias`
    const aliasFilename = join(alias, 'module.ts')
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(aliasFilename, 'export const generation = 0\n')
    // This acceptance owns alias-to-cache identity. Other cases below exercise
    // native events; polling keeps Windows fs.watch queue pressure out of it.
    const ctx = await bootHmr(alias, ['.'], true)
    const filename = join(await realpath(target), 'module.ts')
    const expected = pathToFileURL(filename).href
    const cacheHas = vi.spyOn(ctx.loader.internal!.loadCache, 'has').mockReturnValue(false)
    const observed: string[] = []
    ctx.on('hmr/change', (url) => { observed.push(url) })
    try {
      const deadline = Date.now() + 20_000
      for (let generation = 1; !observed.includes(expected); generation += 1) {
        if (Date.now() >= deadline) {
          throw new Error(`HMR did not observe ${expected} through the alias; observed ${JSON.stringify(observed)}`)
        }
        // The watch base, not the writer spelling, is the alias under test.
        // Grow the file on every write: polling must not depend on timestamp
        // precision when several generations land inside one filesystem tick.
        writeFileSync(filename, `export const generation = ${generation}\n${' '.repeat(generation)}\n`)
        // Leave Chokidar's atomic-write window idle so one coalesced change can publish.
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      expect(cacheHas).toHaveBeenCalledWith(expected)
    } finally {
      await ctx.fiber.dispose()
      unlinkSync(alias)
      rmSync(target, { recursive: true, force: true })
    }
  })

  it('collapses filesystem aliases before registering an exact watch', async () => {
    const target = mkdtempSync(join(tmpdir(), 'arx-hmr-canonical-'))
    const alias = `${target}-alias`
    symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const ctx = await bootHmr(alias)
    try {
      await ctx.hmr.registerConfig('plugins.yml', () => {})
      await expect(ctx.hmr.registerConfig(join(await realpath(target), 'plugins.yml'), () => {}))
        .rejects.toThrow('config path already registered')
    } finally {
      await ctx.fiber.dispose()
      unlinkSync(alias)
      rmSync(target, { recursive: true, force: true })
    }
  })

  it('observes add, change, and unlink outside its module roots', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir)
    const observed: string[] = []
    try {
      await ctx.hmr.registerConfig(filename, () => {
        try {
          observed.push(readFileSync(filename, 'utf8'))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          observed.push('missing')
        }
      })

      writeFileSync(filename, 'one', { flag: 'wx' })
      await eventually(() => observed.includes('one'), 'HMR did not observe config creation')
      writeFileSync(filename, 'two')
      await eventually(() => observed.includes('two'), 'HMR did not observe config change')
      unlinkSync(filename)
      await eventually(() => observed.includes('missing'), 'HMR did not observe config removal')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('observes creation when the config parent did not exist at registration', { timeout: 20_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'arx-hmr-config-'))
    const dir = join(root, 'later')
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(root)
    const observed: string[] = []
    try {
      await ctx.hmr.registerConfig(filename, () => {
        observed.push(readFileSync(filename, 'utf8'))
      })
      mkdirSync(dir)
      writeFileSync(filename, 'created')
      await eventually(() => observed.includes('created'), 'HMR did not observe config creation under a new parent')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('serializes refreshes and waits for them during disposal', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-'))
    const filename = join(dir, 'plugins.yml')
    writeFileSync(filename, 'one')
    const ctx = await bootHmr(dir)
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const observed: string[] = []
    let active = 0
    let maxActive = 0
    try {
      const dispose = await ctx.hmr.registerConfig(filename, async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        observed.push(readFileSync(filename, 'utf8'))
        if (observed.length === 1) {
          started.resolve(undefined)
          await release.promise
        }
        active -= 1
      })
      await started.promise
      writeFileSync(filename, 'two')
      // Chokidar coalesces atomic writes for 100 ms by default. Wait beyond
      // that window so this edit is queued before registration disposal.
      await new Promise(resolve => setTimeout(resolve, 250))

      let disposed = false
      const disposal = dispose().then(() => { disposed = true })
      await Promise.resolve()
      expect(disposed).toBe(false)
      release.resolve(undefined)
      await disposal
      expect(maxActive).toBe(1)
      expect(observed).toEqual(['one', 'two'])
    } finally {
      release.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('normalizes refresh failures and broadcasts them without escaping the watcher', { timeout: 20_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arx-hmr-config-'))
    const filename = join(dir, 'plugins.yml')
    const ctx = await bootHmr(dir)
    const failure = Promise.withResolvers<{ filename: string; error: Error }>()
    let failureCount = 0
    try {
      ctx.on('hmr/config-update-failed', () => {
        throw new Error('observer failed')
      })
      ctx.on('hmr/config-update-failed', (failedFilename, error) => {
        failureCount += 1
        failure.resolve({ filename: failedFilename, error })
      })
      await ctx.hmr.registerConfig(filename, () => { throw 42 })
      writeFileSync(filename, 'invalid')

      const observed = await failure.promise
      expect(observed.filename).toBe(filename)
      expect(observed.error).toBeInstanceOf(Error)
      expect(observed.error.message).toBe('42')

      // Let Chokidar's atomic-write window close before requiring a distinct
      // second notification from the same path.
      await new Promise(resolve => setTimeout(resolve, 250))
      writeFileSync(filename, 'invalid again')
      await eventually(() => failureCount === 2, 'HMR stopped broadcasting after an observer rejected')
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
