import { Context, Service, type Plugin } from '@arx-ai/cordis'
import type { Dict } from '@arx-ai/cosmokit'
import { ModuleLoader, type ModuleJob, type ResolveResult } from '@arx-ai/cordis-plugin-loader'
import type { Include } from '@arx-ai/cordis-plugin-include'
import { FSWatcher, watch, type ChokidarOptions } from 'chokidar'
import { dirname, relative, resolve } from 'node:path'
import { open, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { handleError } from './error.ts'
import type {} from '@arx-ai/cordis-plugin-timer'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import picomatch from 'picomatch'
import z from '@arx-ai/schemastery'

declare module '@arx-ai/cordis' {
  interface Context {
    hmr: Hmr
  }

  interface Events {
    'hmr/change'(url: string): void
    'hmr/reload'(reloads: Map<Plugin, Reload>): void
    /**
     * A watched config-file refresh failed.
     * @param filename - Absolute path observed by HMR.
     * @param error - Normalized refresh failure.
     * @mode parallel
     */
    'hmr/config-update-failed'(filename: string, error: Error): Promise<void> | void
  }
}

/**
 * Recursively collect all module dependencies from a ModuleJob.
 * Skips node: builtins and node_modules to focus on user code.
 */
async function loadDependencies(job: ModuleJob, ignored = new Set<string>()) {
  const dependencies = new Set<string>()
  async function traverse(job: ModuleJob) {
    if (ignored.has(job.url) || dependencies.has(job.url)) return
    if (job.url.startsWith('node:') || job.url.includes('/node_modules/')) return
    dependencies.add(job.url)
    const children = await job.linked
    await Promise.all(Array.prototype.map.call(children, traverse))
  }
  await traverse(job)
  return dependencies
}

interface Reload {
  filename: string
  runtime?: Plugin.Runtime
}

interface ConfigRefresh {
  dirty: boolean
  running?: Promise<void>
}

interface ConfigRegistration {
  watcher: FSWatcher
  /** Stop the exact-path poll and wait for its in-flight read; set once the registration's effect exists. */
  stopPoll?: () => Promise<void>
}

/**
 * Observable state of one exact config path. Two states are equal only when
 * presence, inode, size, nanosecond mtime, and (for files up to the hash limit)
 * a SHA-256 content digest all match, so two writes inside one timestamp tick
 * or an atomic replace by rename still compare unequal.
 */
interface ConfigFileState {
  exists: boolean
  ino?: bigint
  size?: bigint
  mtimeNs?: bigint
  digest?: string
}

/**
 * Read the comparable state of an exact config path. The digest read stops one
 * byte past the smaller of `hashLimit` and the `stat` size, so a file that grows
 * between the `stat` and the read compares by metadata only.
 * @param filename - Absolute config path.
 * @param hashLimit - Largest size in bytes whose content is hashed; larger files compare by metadata only.
 * @returns the path's state; a missing path, a missing parent, or a path that is not a regular file is `{ exists: false }`.
 * @throws any `stat` or read failure other than `ENOENT` and `ENOTDIR`.
 */
async function readConfigFileState(filename: string, hashLimit: number): Promise<ConfigFileState> {
  let stats
  try {
    stats = await stat(filename, { bigint: true })
  } catch (error) {
    // A missing file or missing parent is a state the poll compares, not a failure.
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
    throw error
  }
  // A directory or other non-file at the path is no config file, as for the native watcher.
  if (!stats.isFile()) return { exists: false }
  const state: ConfigFileState = { exists: true, ino: stats.ino, size: stats.size, mtimeNs: stats.mtimeNs }
  if (stats.size <= BigInt(hashLimit)) {
    try {
      // The extra byte detects a file that grew after the stat; it then compares by metadata only.
      const expected = Math.min(hashLimit, Number(stats.size))
      const content = await readAtMost(filename, expected + 1)
      if (content.length <= expected) state.digest = createHash('sha256').update(content).digest('hex')
    } catch (error) {
      // Removed between stat and read: the caller compares the missing state.
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false }
      throw error
    }
  }
  return state
}

/** Resolved exact-config poll settings. */
interface ConfigPollSpec {
  interval: number
  hashLimit: number
}

/**
 * Resolve the exact-config poll settings: a 500 ms interval and a 64 KiB digest
 * limit when the config omits them. The measured cost behind both defaults is
 * item 21 of vendor/README.md.
 * @param config - Validated HMR config.
 * @returns the poll interval in milliseconds and the digest size limit in bytes.
 */
function resolveConfigPoll(config: Hmr.Config): ConfigPollSpec {
  return {
    interval: config.configPollInterval === undefined ? 500 : config.configPollInterval,
    hashLimit: config.configHashLimit === undefined ? 65_536 : config.configHashLimit,
  }
}

/**
 * Read the first bytes of a file into a buffer of exactly `limit` bytes.
 * @param filename - File path.
 * @param limit - Largest number of bytes to read.
 * @returns up to `limit` bytes from the start of the file.
 * @throws any open or read failure.
 */
async function readAtMost(filename: string, limit: number): Promise<Buffer> {
  const handle = await open(filename, 'r')
  try {
    const buffer = Buffer.alloc(limit)
    let length = 0
    while (length < limit) {
      const { bytesRead } = await handle.read(buffer, length, limit - length, length)
      if (bytesRead === 0) break
      length += bytesRead
    }
    return buffer.subarray(0, length)
  } finally {
    await handle.close()
  }
}

/**
 * Compare two exact config path states.
 * @param left - Earlier state.
 * @param right - Later state.
 * @returns whether no observable field differs.
 */
function sameConfigFileState(left: ConfigFileState, right: ConfigFileState): boolean {
  return left.exists === right.exists
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.digest === right.digest
}

async function findWatchRoot(filename: string): Promise<{ filename: string; root: string; depth: number }> {
  let root = dirname(filename)
  let depth = 0
  while (true) {
    try {
      if (!(await stat(root)).isDirectory()) throw new Error(`config watch parent is not a directory: ${root}`)
      const canonicalRoot = await realpath(root)
      return {
        filename: resolve(canonicalRoot, relative(root, filename)),
        root: canonicalRoot,
        depth,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = dirname(root)
      if (parent === root) throw error
      root = parent
      depth += 1
    }
  }
}

class Hmr extends Service {
  static inject = ['loader', 'timer']

  public baseDir: string

  private internal: ModuleLoader
  private watcher!: FSWatcher
  private readonly configs = new Map<string, ConfigRegistration>()
  private readonly configRefreshes = new WeakMap<object, ConfigRefresh>()
  private readonly refreshTasks = new Set<Promise<void>>()

  /**
   * Changes from externals will always trigger a full reload.
   * Externals are the dependency tree of the CLI worker entry point.
   */
  private externals!: Set<string>

  /**
   * Files that should be reloaded (accepted changes).
   * Includes all stashed files and their dependents.
   */
  private accepted!: Set<string>

  /**
   * Files that should NOT be reloaded.
   * Includes externals and files whose dependents are all declined.
   */
  private declined!: Set<string>

  /** Stashed file changes waiting to be processed */
  private stashed = new Set<string>()

  constructor(ctx: Context, public config: Hmr.Config) {
    super(ctx, 'hmr')
    if (!this.ctx.loader.internal) {
      throw new Error('--expose-internals is required for HMR service')
    }
    this.internal = this.ctx.loader.internal
    this.baseDir = fileURLToPath(new URL(config.base || '.', ctx.baseUrl))
  }

  /**
   * Watch one exact config path outside the configured module roots. Every
   * add, change, or unlink made after this method resolves reaches `refresh`
   * on every platform: a native watcher reports changes with low latency, and
   * a poll of the exact path every `configPollInterval` milliseconds compares
   * against a state read before the watcher opens, so a change the native
   * watcher misses while it starts is reported by the next poll.
   * @param filename - Config path, resolved against the HMR base directory.
   * @param refresh - Refresh callback run serially on add, change, or unlink; one change can run it more than once.
   * @returns an asynchronous disposer that stops the poll, closes the watcher, and waits for active work.
   * @throws when HMR is inactive, the path is already registered, reading the path's initial
   *   state fails (for example `EACCES`), or watcher startup fails.
   */
  async registerConfig(filename: string, refresh: () => Promise<void> | void): Promise<() => Promise<void>> {
    if (!this.watcher) throw new Error('HMR is not active')
    filename = resolve(this.baseDir, filename)
    const target = await findWatchRoot(filename)
    const watchFilename = target.filename
    const { interval: configPollInterval, hashLimit: configHashLimit } = resolveConfigPoll(this.config)
    // The baseline is read before the watcher opens and awaited before this
    // method resolves, so every later write differs from it whether or not the
    // native watcher is live yet (see vendor/README.md).
    let baseline = await readConfigFileState(watchFilename, configHashLimit)
    if (this.configs.has(watchFilename)) throw new Error(`config path already registered: ${filename}`)

    const { root, depth } = target
    const watcher = watch(root, {
      ...this.config,
      cwd: undefined,
      depth,
      ignored: undefined,
      ignoreInitial: false,
    })
    const registration: ConfigRegistration = { watcher }
    this.configs.set(watchFilename, registration)
    const onChange = (path: string) => {
      const observed = resolve(path)
      if (observed !== filename && observed !== watchFilename) return
      this.refreshConfig(registration, filename, refresh)
    }
    watcher.on('add', onChange)
    watcher.on('change', onChange)
    watcher.on('unlink', onChange)

    const ready = Promise.withResolvers<void>()
    let readyState: 'pending' | 'resolved' | 'rejected' = 'pending'
    watcher.once('ready', () => {
      readyState = 'resolved'
      ready.resolve()
    })
    watcher.on('error', (error) => {
      if (readyState === 'pending') {
        readyState = 'rejected'
        ready.reject(error)
      } else {
        this.ctx.logger.warn(error)
      }
    })

    try {
      await ready.promise
      // The effect exists before the poll starts, so an inactive context that
      // rejects the effect leaves no timer behind.
      const dispose = this.ctx.effect(() => async () => {
        await registration.stopPoll?.()
        if (this.configs.get(watchFilename) === registration) this.configs.delete(watchFilename)
        await watcher.close()
        await this.configRefreshes.get(registration)?.running
      }, 'hmr.registerConfig()')
      registration.stopPoll = this.startConfigPoll(
        registration, filename, watchFilename, baseline, configPollInterval, configHashLimit, refresh,
      )
      return dispose
    } catch (error) {
      this.configs.delete(watchFilename)
      await watcher.close()
      throw error
    }
  }

  /**
   * Poll one exact config path until stopped, refreshing when its state differs
   * from the last state seen. A failing read is logged once until it changes or
   * a read succeeds, so a persistent failure does not log every interval.
   * @param registration - Registration whose serialized refresh runs.
   * @param filename - Requested config path passed to the refresh.
   * @param watchFilename - Canonical config path to read.
   * @param baseline - State read before the watcher opened.
   * @param interval - Milliseconds between the end of one read and the next.
   * @param hashLimit - Largest file size in bytes whose digest is compared.
   * @param refresh - Refresh callback.
   * @returns a function that stops the poll and waits for its in-flight read.
   */
  private startConfigPoll(
    registration: ConfigRegistration,
    filename: string,
    watchFilename: string,
    baseline: ConfigFileState,
    interval: number,
    hashLimit: number,
    refresh: () => Promise<void> | void,
  ): () => Promise<void> {
    let closed = false
    let timer: NodeJS.Timeout | undefined
    let polling: Promise<void> | undefined
    let lastFailure: string | undefined
    const poll = async () => {
      try {
        const next = await readConfigFileState(watchFilename, hashLimit)
        lastFailure = undefined
        if (closed || sameConfigFileState(baseline, next)) return
        baseline = next
        this.refreshConfig(registration, filename, refresh)
      } catch (error) {
        const failure = String(error)
        if (failure !== lastFailure) this.ctx.logger.warn(error)
        lastFailure = failure
      }
    }
    const schedule = () => {
      timer = setTimeout(() => {
        polling = poll().finally(() => {
          polling = undefined
          if (!closed) schedule()
        })
      }, interval)
    }
    schedule()
    return async () => {
      closed = true
      clearTimeout(timer)
      await polling
    }
  }

  /**
   * Resolve a module specifier to a URL, compatible with Node 22-24.
   */
  private async _resolve(specifier: string, parentURL: string, attrs: ImportAttributes): Promise<ResolveResult> {
    switch (this.internal.version) {
      case 'v1': return await this.internal.resolve(specifier, parentURL, attrs)
      case 'v2': return this.internal.resolveSync(parentURL, { specifier, attributes: attrs })
    }
  }

  async* [Service.init]() {
    yield async () => {
      await this.watcher?.close()
      await Promise.allSettled([...this.configs.values()].map(async (registration) => {
        await registration.stopPoll?.()
        await registration.watcher.close()
      }))
      this.configs.clear()
      await Promise.allSettled([...this.refreshTasks])
    }

    const { loader } = this.ctx
    const { root, ignored } = this.config
    if (!this.config.base) {
      this.ctx.logger.info('watching %o', root)
    } else {
      this.ctx.logger.info('watching %o in %s', root, this.baseDir)
    }

    const match = picomatch(ignored)
    const watchBaseDir = await realpath(this.baseDir)

    // Collect externals before opening the watcher so every post-ready change
    // is observed by listeners that already have their classification state.
    const mainUrl = pathToFileURL(resolve(process.argv[1])).href
    const mainJob = this.internal.loadCache.get(mainUrl)
    if (mainJob) {
      this.externals = await loadDependencies(mainJob)
    } else {
      this.externals = new Set()
    }

    this.watcher = watch(root, {
      ...this.config,
      cwd: watchBaseDir,
      ignored: path => match(relative(watchBaseDir, path)),
      // The initial scan re-announces files the boot just consumed: an `add`
      // for a config file refreshes an include whose initial apply may still
      // be in flight, and a failing apply then rolls this plugin back while
      // the scan-triggered refresh waits on that apply — a teardown deadlock
      // that strands boot without a diagnostic. Only events after the scan
      // matter here; `registerConfig` keeps its own initial scan because a
      // user patch layer present at registration must apply once.
      ignoreInitial: true,
    })

    const partialReload = this.ctx.debounce(() => this.partialReload(), this.config.debounce)

    const onChange = (kind: 'add' | 'change' | 'unlink', path: string) => {
      this.ctx.logger.debug('%s detected at %C', kind, path)
      const filename = resolve(watchBaseDir, path)
      const configuredFilename = resolve(this.baseDir, path)
      // Config reload: the file is a loader config file (e.g. cordis.yml).
      for (const entry of loader.entries()) {
        const include = entry.subtree as Include | undefined
        if (include?.filename !== filename && include?.filename !== configuredFilename) continue
        this.refreshConfig(include, include.filename, () => include.refresh())
        return
      }

      if (kind !== 'change') return
      const url = pathToFileURL(filename).href

      // Full reload: the changed file is part of the framework
      if (this.externals.has(url)) return loader.exit()

      // Partial reload: the file is in the ESM loadCache
      // In Node 24, both CJS and ESM modules imported via import() end up
      // in loadCache, so this check covers all module formats.
      if (loader.internal!.loadCache.has(url)) {
        this.stashed.add(url)
        return partialReload()
      }

      this.ctx.emit('hmr/change', url)
    }
    this.watcher.on('add', path => onChange('add', path))
    this.watcher.on('change', path => onChange('change', path))
    this.watcher.on('unlink', path => onChange('unlink', path))

    const ready = Promise.withResolvers<void>()
    let readyState: 'pending' | 'resolved' | 'rejected' = root.length === 0 ? 'resolved' : 'pending'
    if (root.length === 0) {
      ready.resolve()
    } else {
      this.watcher.once('ready', () => {
        readyState = 'resolved'
        ready.resolve()
      })
    }
    this.watcher.on('error', (error) => {
      if (readyState === 'pending') {
        readyState = 'rejected'
        ready.reject(error)
      } else {
        this.ctx.logger.warn(error)
      }
    })
    await ready.promise
  }

  private refreshConfig(key: object, filename: string, refresh: () => Promise<void> | void) {
    const state = this.configRefreshes.get(key) ?? { dirty: false }
    this.configRefreshes.set(key, state)
    state.dirty = true
    if (state.running) return
    const task = (async () => {
      do {
        state.dirty = false
        try {
          await refresh()
        } catch (reason) {
          const error = reason instanceof Error ? reason : new Error(String(reason), { cause: reason })
          this.ctx.logger.warn('config reload at %C failed', filename)
          this.ctx.logger.warn(error)
          try {
            await this.ctx.parallel('hmr/config-update-failed', filename, error)
          } catch (rejection) {
            this.ctx.logger.warn(rejection)
          }
        }
      } while (state.dirty)
    })().finally(() => {
      state.running = undefined
      this.refreshTasks.delete(task)
    })
    state.running = task
    this.refreshTasks.add(task)
  }

  // hide stack trace from HMR
  getOuterStack = (): string[] => [
    // '    at HMR.partialReload (<anonymous>)',
  ]

  async getLinked(url: string) {
    const job = this.internal.loadCache.get(url)
    if (!job) return []
    const linked = await job.linked
    return Array.prototype.map.call(linked, (job: ModuleJob) => job.url) as string[]
  }

  /**
   * Classify changed files into accepted (should reload) and declined (should not).
   *
   * A file is accepted if it's directly changed (stashed) or if any of its
   * dependents are accepted. A file is declined if all its dependents are
   * declined or if it's an external.
   */
  private async analyzeChanges() {
    const pending: string[] = []

    this.accepted = new Set(this.stashed)
    this.declined = new Set(this.externals)

    const isExcluded = (url: string) => url.startsWith('node:') || url.includes('/node_modules/')

    await Promise.all([...this.stashed].map(async (url) => {
      const children = await this.getLinked(url)
      for (const child of children) {
        if (this.accepted.has(child) || this.declined.has(child) || isExcluded(child)) continue
        pending.push(child)
      }
    }))

    while (pending.length) {
      let index = 0, hasUpdate = false
      while (index < pending.length) {
        const url = pending[index]
        const children = await this.getLinked(url)
        let isDeclined = true, isAccepted = false
        for (const child of children) {
          if (this.declined.has(child) || isExcluded(child)) continue
          if (this.accepted.has(child)) {
            isAccepted = true
            break
          } else {
            isDeclined = false
            if (!pending.includes(child)) {
              hasUpdate = true
              pending.push(child)
            }
          }
        }
        if (isAccepted || isDeclined) {
          hasUpdate = true
          pending.splice(index, 1)
          if (isAccepted) {
            this.accepted.add(url)
          } else {
            this.declined.add(url)
          }
        } else {
          index++
        }
      }
      if (!hasUpdate) break
    }

    for (const url of pending) {
      this.declined.add(url)
    }
  }

  private async partialReload() {
    await this.analyzeChanges()

    const pending = new Map<ModuleJob, Plugin>()
    const reloads = new Map<Plugin, Reload>()

    // Build a map of plugin names per config tree URL.
    // Plugin entry files are treated as atomic reload units.
    const nameMap: Dict<Set<string>> = Object.create(null)
    for (const entry of this.ctx.loader.entries()) {
      (nameMap[entry.parent.tree.ctx.baseUrl!] ??= new Set()).add(entry.options.name)
    }

    // Resolve each plugin name to its file URL and check if it needs reload
    for (const baseUrl in nameMap) {
      for (const name of nameMap[baseUrl]) {
        try {
          const { url } = await this._resolve(name, baseUrl, {})
          if (this.declined.has(url)) continue
          const job = this.internal.loadCache.get(url)
          const plugin = this.ctx.loader.unwrapExports(job?.module?.getNamespace())
          if (!job || !plugin) continue
          pending.set(job, plugin)
          this.declined.add(url)
        } catch (err) {
          this.ctx.logger.warn(err)
        }
      }
    }

    // Check each pending plugin's dependency tree for accepted files
    for (const [job, plugin] of pending) {
      this.declined.delete(job.url)
      const dependencies = [...await loadDependencies(job, this.declined)]
      this.declined.add(job.url)

      if (!dependencies.some(dep => this.accepted.has(dep))) continue
      dependencies.forEach(dep => this.accepted.add(dep))

      reloads.set(plugin, {
        filename: job.url,
        runtime: this.ctx.registry.get(plugin),
      })
    }

    /**
     * Clear module caches for all accepted files before re-importing.
     *
     * We need to clear both:
     * 1. ESM loadCache — managed by Node's internal ModuleLoader
     * 2. CJS Module._cache — for CJS modules that were imported via import()
     *
     * In Node 24, CJS modules loaded via import() appear in both caches.
     * If we only clear loadCache, the CJS cache may serve stale modules.
     *
     * We use Map.prototype methods directly on loadCache because:
     * - In Node 22/23, loadCache is a plain Map<url, ModuleJob>
     * - In Node 24, loadCache is a LoadCache extends Map<url, { [type]: ModuleJob }>
     *   where .delete() only sets the type slot to undefined (doesn't remove the entry)
     * Using Map.prototype.delete ensures complete removal in both versions.
     */
    const esmBackup: Dict = Object.create(null)
    const cjsBackup: Dict = Object.create(null)
    const require = createRequire(import.meta.url)
    for (const filename of this.accepted) {
      // Backup and clear ESM loadCache
      const job = Map.prototype.get.call(this.internal.loadCache, filename)
      esmBackup[filename] = job
      Map.prototype.delete.call(this.internal.loadCache, filename)

      // Backup and clear CJS Module._cache
      try {
        const filepath = fileURLToPath(filename)
        if (require.cache[filepath]) {
          cjsBackup[filepath] = require.cache[filepath]
          delete require.cache[filepath]
        }
      } catch {
        // filename might not be a file: URL (e.g. node: protocol), ignore
      }
    }

    const rollback = () => {
      for (const filename in esmBackup) {
        Map.prototype.set.call(this.internal.loadCache, filename, esmBackup[filename])
      }
      for (const filepath in cjsBackup) {
        require.cache[filepath] = cjsBackup[filepath]
      }
    }

    // Attempt to re-import all plugin entry files
    const attempts: Dict = {}
    try {
      for (const [, { filename }] of reloads) {
        attempts[filename] = this.ctx.loader.unwrapExports(await this.ctx.loader.import(filename, this.getOuterStack))
      }
    } catch (e) {
      handleError(this.ctx, e)
      return rollback()
    }

    const reload = (plugin: any, runtime: Plugin.Runtime) => {
      if (!runtime) return
      for (const oldFiber of runtime.fibers) {
        const fiber = oldFiber.parent.registry.plugin(plugin, oldFiber._config, this.getOuterStack)
        fiber.entry = oldFiber.entry
        if (fiber.entry) fiber.entry.fiber = fiber
      }
    }

    try {
      for (const [plugin, { filename, runtime }] of reloads) {
        if (!runtime) continue
        const path = relative(this.baseDir, fileURLToPath(filename))

        try {
          this.ctx.registry.delete(plugin)
        } catch (err) {
          this.ctx.logger.warn('failed to dispose plugin at %C', path)
          this.ctx.logger.warn(err)
        }

        try {
          reload(attempts[filename], runtime)
          this.ctx.logger.info('reload plugin at %C', path)
        } catch (err) {
          this.ctx.logger.warn('failed to reload plugin at %C', path)
          this.ctx.logger.warn(err)
          throw err
        }
      }
    } catch {
      // Rollback: restore caches and re-register old plugins
      rollback()
      for (const [plugin, { filename, runtime }] of reloads) {
        if (!runtime) continue
        try {
          this.ctx.registry.delete(attempts[filename])
          reload(plugin, runtime)
        } catch (err) {
          this.ctx.logger.warn(err)
        }
      }
      return
    }

    this.ctx.emit('hmr/reload', reloads)
    this.stashed = new Set()
  }
}

namespace Hmr {
  export interface Config extends ChokidarOptions {
    base?: string
    root: string[]
    debounce: number
    ignored: string[]
    /** Milliseconds between polls of each exact config path; see {@link resolveConfigPoll}. */
    configPollInterval?: number
    /** Largest exact config file, in bytes, whose content digest the poll compares; see {@link resolveConfigPoll}. */
    configHashLimit?: number
  }

  export const Config: z<Config> = z.object({
    base: z.string(),
    root: z.array(String).role('table').default(['.']),
    ignored: z.array(String).role('table').default([
      '**/node_modules',
      '**/.*',
      'cache',
      'data',
    ]),
    debounce: z.natural().role('ms').default(100),
    configPollInterval: z.number().step(1).min(1).max(2 ** 31 - 1).role('ms'),
    configHashLimit: z.number().step(1).min(0),
  })
  // [arx-harness] vendored modification: removed `.i18n({ 'en-US': enUS, 'zh-CN': zhCN })`
  // and the corresponding `./locales/*.yml` imports, to avoid a runtime YAML import hook
  // (@cordisjs/unyaml) that we don't vendor. See vendor/README.md.
}

export default Hmr
