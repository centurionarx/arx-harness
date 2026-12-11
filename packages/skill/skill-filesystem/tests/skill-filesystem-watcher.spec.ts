import { EventEmitter } from 'node:events'
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import SkillRegistry from '@arx-ai/arx-skill'

interface FakeWatcherControl {
  emitter: EventEmitter
  closeCalls: number
  options: Record<string, unknown>
  path: string
}

interface FakeStatGate {
  started: PromiseWithResolvers<undefined>
  release: PromiseWithResolvers<undefined>
}

const watcherHarness = vi.hoisted(() => ({
  watchers: [] as FakeWatcherControl[],
  startupErrors: [] as Error[],
  closeErrors: 0,
  deferredReady: 0,
  ancestorPolls: [] as string[],
  pollGates: [] as { path: string; gate: FakeStatGate }[],
  pollFaults: [] as Error[],
  statGates: [] as FakeStatGate[],
  /** Paths the provider stats through `node:fs/promises`, in call order. */
  statPaths: [] as string[],
  /** Ancestor polls whose result reached the provider, in settlement order. */
  settledPolls: [] as string[],
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    stat(path: string, callback: (error: Error | null, info?: unknown) => void) {
      watcherHarness.ancestorPolls.push(path)
      const held = watcherHarness.pollGates.findIndex(entry => entry.path === path)
      const gate = held === -1 ? undefined : watcherHarness.pollGates.splice(held, 1)[0]?.gate
      const fault = watcherHarness.pollFaults.shift()
      const report = (error: Error | null, info?: unknown): void => {
        callback(error, info)
        watcherHarness.settledPolls.push(path)
      }
      const run = (): void => {
        if (fault === undefined) actual.stat(path, report)
        else report(fault)
      }
      if (gate === undefined) {
        run()
        return
      }
      gate.started.resolve(undefined)
      void gate.release.promise.then(run)
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async stat(...args: Parameters<typeof actual.stat>) {
      watcherHarness.statPaths.push(String(args[0]))
      const gate = watcherHarness.statGates.shift()
      if (gate !== undefined) {
        gate.started.resolve(undefined)
        await gate.release.promise
      }
      return await actual.stat(...args)
    },
  }
})

vi.mock('chokidar', () => ({
  default: {
    watch(path: unknown, options: Record<string, unknown>) {
      const emitter = new EventEmitter() as EventEmitter & { close(): Promise<void> }
      const control: FakeWatcherControl = { emitter, closeCalls: 0, options, path: String(path) }
      emitter.close = async () => {
        control.closeCalls += 1
        if (watcherHarness.closeErrors > 0) {
          watcherHarness.closeErrors -= 1
          throw new Error('close failed')
        }
      }
      watcherHarness.watchers.push(control)
      queueMicrotask(() => {
        if (watcherHarness.deferredReady > 0) {
          watcherHarness.deferredReady -= 1
          return
        }
        const error = watcherHarness.startupErrors.shift()
        if (error === undefined) emitter.emit('ready')
        else emitter.emit('error', error)
      })
      return emitter
    },
  },
}))

const SkillFileSystem = await import('../src/index.ts')

async function tempDir(name: string): Promise<string> {
  return await import('node:fs/promises').then(fs => fs.mkdtemp(join(tmpdir(), `arx-${name}-`)))
}

async function writeSkill(root: string, name: string): Promise<void> {
  const directory = join(root, name)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n\nBody.\n`)
}

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0))
}

beforeEach(() => {
  watcherHarness.watchers.length = 0
  watcherHarness.startupErrors.length = 0
  watcherHarness.closeErrors = 0
  watcherHarness.deferredReady = 0
  watcherHarness.ancestorPolls.length = 0
  watcherHarness.pollGates.length = 0
  watcherHarness.pollFaults.length = 0
  watcherHarness.statGates.length = 0
  watcherHarness.statPaths.length = 0
  watcherHarness.settledPolls.length = 0
})

describe('skill-filesystem watcher failures', () => {
  it('canonicalizes an existing root before opening its native watcher', async () => {
    const target = await tempDir('skill-watch-canonical-target')
    const aliasParent = await tempDir('skill-watch-canonical-alias')
    const alias = join(aliasParent, 'alias')
    await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const root = join(alias, '.arx/skills')
    await writeSkill(root, 'canonical-skill')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(alias, '.arx'),
      agentsHome: join(alias, '.agents'),
      watch: true,
    })

    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['canonical-skill'])
    expect(watcherHarness.watchers[0]?.path).toBe(await realpath(root))
    expect(watcherHarness.watchers[0]?.options.persistent).toBe(true)
    await fiber.dispose()
  })

  it('preserves a symlink root when link following is disabled', async () => {
    const target = await tempDir('skill-watch-link-target')
    const aliasParent = await tempDir('skill-watch-link-alias')
    const alias = join(aliasParent, 'skills')
    await writeSkill(target, 'linked-skill')
    await symlink(target, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      includeDefaultRoots: false,
      customSkillDirs: [alias],
      watch: true,
      watchFollowSymlinks: false,
    })

    try {
      expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['linked-skill'])
      expect(watcherHarness.watchers[0]?.path).toBe(alias)
      expect(watcherHarness.watchers[0]?.options.followSymlinks).toBe(false)
    } finally {
      await fiber.dispose()
      await rm(aliasParent, { recursive: true, force: true })
      await rm(target, { recursive: true, force: true })
    }
  })

  it('ignores missing-path probes until the observed path actually changes', async () => {
    const home = await tempDir('skill-watch-missing-stable')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
    })
    expect(await ctx.skills.snapshot()).toEqual({ skills: [], complete: true })
    const canonicalHome = await realpath(home)
    const nextPaths = [join(canonicalHome, '.arx'), join(canonicalHome, '.agents')]
    let invalidations = 0
    ctx.on('skills/change', () => { invalidations += 1 })
    const pollsOf = (path: string): number => watcherHarness.ancestorPolls.filter(polled => polled === path).length

    await vi.waitFor(() => {
      for (const path of nextPaths) expect(pollsOf(path)).toBeGreaterThanOrEqual(3)
    })
    // A regular file is not a directory to descend into, so the observed mode stays the same.
    // The poll still sees the class change and re-resolves the mode, which stats the root.
    const statsBefore = watcherHarness.statPaths.length
    await writeFile(join(home, '.agents'), 'not a directory')
    await vi.waitFor(() => { expect(watcherHarness.statPaths.length).toBeGreaterThan(statsBefore) })
    const pollsBefore = pollsOf(join(canonicalHome, '.agents'))
    await vi.waitFor(() => { expect(pollsOf(join(canonicalHome, '.agents'))).toBeGreaterThanOrEqual(pollsBefore + 3) })

    expect(invalidations).toBe(0)
    expect(await ctx.skills.snapshot()).toEqual({ skills: [], complete: true })
    await fiber.dispose()
  })

  it('keeps skills loadable across persistent watcher startup failures without caching them', async () => {
    const home = await tempDir('skill-watch-start-error')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'retry-skill')
    watcherHarness.startupErrors.push(
      new Error('watch failed once'),
      new Error('watch failed twice'),
      new Error('watch failed three times'),
    )
    watcherHarness.closeErrors = 1
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchUsePolling: true,
      watchFollowSymlinks: false,
      watchPollIntervalMs: 10,
      watchStabilityThresholdMs: 20,
    })

    expect(await ctx.skills.snapshot()).toMatchObject({
      skills: [{ name: 'retry-skill' }],
      complete: false,
    })
    expect((await ctx.skills.get('retry-skill'))?.content).toBe('Body.')
    expect(await ctx.skills.snapshot()).toMatchObject({
      skills: [{ name: 'retry-skill' }],
      complete: false,
    })
    expect(watcherHarness.watchers).toHaveLength(3)
    expect(watcherHarness.watchers[0]?.options).toMatchObject({
      atomic: true,
      depth: 1,
      followSymlinks: false,
      usePolling: true,
      interval: 10,
      awaitWriteFinish: {
        stabilityThreshold: 20,
        pollInterval: 10,
      },
    })

    await fiber.dispose()
  })

  it('filters events, coalesces invalidation, recovers runtime errors, and contains late callbacks', async () => {
    const home = await tempDir('skill-watch-runtime-error')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'watched-skill')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
      watchStabilityThresholdMs: 20,
    })
    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['watched-skill'])
    let invalidations = 0
    ctx.on('skills/change', () => { invalidations += 1 })
    const first = watcherHarness.watchers[0]
    if (first === undefined) throw new Error('expected a root watcher')

    first.emitter.emit('change', join(first.path, 'notes.txt'))
    first.emitter.emit('change', join(home, 'outside.md'))
    first.emitter.emit('change', join(first.path, 'watched-skill/references.md'))
    first.emitter.emit('change', join(first.path, '.system/SKILL.md'))
    await settle()
    expect(invalidations).toBe(0)

    first.emitter.emit('change', join(first.path, 'watched-skill/SKILL.md'))
    first.emitter.emit('change', join(first.path, 'watched-skill/SKILL.md'))
    await settle()
    expect(invalidations).toBe(1)

    watcherHarness.closeErrors = 1
    watcherHarness.startupErrors.push(new Error('runtime rewatch failed'))
    first.emitter.emit('error', new Error('runtime watch failed'))
    await vi.waitFor(() => { expect(watcherHarness.watchers.length).toBeGreaterThanOrEqual(2) })
    expect(invalidations).toBeGreaterThanOrEqual(2)
    expect(await ctx.skills.snapshot()).toMatchObject({
      skills: [{ name: 'watched-skill' }],
      complete: true,
    })

    await fiber.dispose()
    first.emitter.emit('change', join(first.path, 'watched-skill/SKILL.md'))
    first.emitter.emit('error', new Error('late error'))
    await settle()
  })

  it('replaces a retained watcher when its root emits unlinkDir', async () => {
    const home = await tempDir('skill-watch-root-unlink')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'removed-skill')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
      watchStabilityThresholdMs: 20,
    })

    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['removed-skill'])
    const original = watcherHarness.watchers[0]
    if (original === undefined) throw new Error('expected a root watcher')

    await rm(root, { recursive: true })
    original.emitter.emit('unlinkDir', original.path)
    await vi.waitFor(() => { expect(original.closeCalls).toBeGreaterThan(0) })
    await vi.waitFor(() => {
      expect(watcherHarness.ancestorPolls).toContain(original.path)
    })

    await fiber.dispose()
  })

  it('re-probes a retained root after child unlink and observes immediate recreation', async () => {
    const home = await tempDir('skill-watch-root-reprobe')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'old-skill')
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
      watchStabilityThresholdMs: 20,
    })

    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['old-skill'])
    const original = watcherHarness.watchers[0]
    if (original === undefined) throw new Error('expected a root watcher')

    await rm(root, { recursive: true })
    original.emitter.emit('unlink', join(original.path, 'old-skill/SKILL.md'))
    await settle()
    expect(await ctx.skills.snapshot()).toEqual({ skills: [], complete: true })

    await writeSkill(root, 'recreated-skill')
    await vi.waitFor(() => { expect(watcherHarness.watchers).toHaveLength(2) })
    await settle()

    expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['recreated-skill'])
    await fiber.dispose()
  })

  it('observes a missing root created before its first ancestor poll completes', async () => {
    const home = await tempDir('skill-watch-missing-before-poll')
    const gate = { started: Promise.withResolvers<undefined>(), release: Promise.withResolvers<undefined>() }
    watcherHarness.pollGates.push({ path: join(await realpath(home), '.agents'), gate })
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
      watchStabilityThresholdMs: 20,
    })

    expect(await ctx.skills.list()).toEqual([])
    await gate.started.promise
    await writeSkill(join(home, '.agents/skills'), 'early-skill')
    gate.release.resolve(undefined)
    await vi.waitFor(async () => {
      expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['early-skill'])
    })
    await fiber.dispose()
  })

  it('skips overlapping ticks and adds no invalidation from a poll that settles after disposal', async () => {
    const home = await tempDir('skill-watch-poll-after-close')
    const gate = { started: Promise.withResolvers<undefined>(), release: Promise.withResolvers<undefined>() }
    const heldPath = join(await realpath(home), '.agents')
    watcherHarness.pollGates.push({ path: heldPath, gate })
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
    })
    let invalidations = 0
    ctx.on('skills/change', () => { invalidations += 1 })

    expect(await ctx.skills.list()).toEqual([])
    await gate.started.promise
    const pollsOfHeld = (): number => watcherHarness.ancestorPolls.filter(polled => polled === heldPath).length
    // Ticks of the other ancestor keep running while the held probe has not settled.
    await vi.waitFor(() => { expect(watcherHarness.ancestorPolls.length).toBeGreaterThanOrEqual(4) })
    expect(pollsOfHeld()).toBe(1)
    // Only the held probe can observe this directory, and it settles after close.
    await mkdir(heldPath)
    expect(invalidations).toBe(0)
    await fiber.dispose()
    const afterDispose = invalidations
    gate.release.resolve(undefined)
    await settle()

    expect(invalidations).toBe(afterDispose)
  })

  it('discards a held poll whose observation a rewatch replaced', async () => {
    const home = await tempDir('skill-watch-poll-after-rewatch')
    const canonicalHome = await realpath(home)
    const gate = { started: Promise.withResolvers<undefined>(), release: Promise.withResolvers<undefined>() }
    watcherHarness.pollGates.push({ path: join(canonicalHome, '.agents'), gate })
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
    })
    let invalidations = 0
    ctx.on('skills/change', () => { invalidations += 1 })

    expect(await ctx.skills.list()).toEqual([])
    await gate.started.promise
    await mkdir(join(home, '.agents'))
    // The unheld `.arx` poll invalidates the catalog, so the next list re-probes `.agents`
    // and replaces its observation while the old poll is still held.
    await mkdir(join(home, '.arx'))
    await vi.waitFor(() => { expect(invalidations).toBeGreaterThan(0) })
    expect(await ctx.skills.list()).toEqual([])
    await vi.waitFor(() => {
      expect(watcherHarness.ancestorPolls).toContain(join(canonicalHome, '.agents/skills'))
    })
    const beforeRelease = invalidations
    const heldPath = join(canonicalHome, '.agents')
    const settledOf = (): number => watcherHarness.settledPolls.filter(path => path === heldPath).length
    const settledBefore = settledOf()
    gate.release.resolve(undefined)
    await vi.waitFor(() => { expect(settledOf()).toBeGreaterThan(settledBefore) })
    await settle()

    expect(invalidations).toBe(beforeRelease)
    await fiber.dispose()
  })

  it('treats an unreadable segment as a change and retries observation', async () => {
    const home = await tempDir('skill-watch-unreadable')
    const fault = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    const gate = { started: Promise.withResolvers<undefined>(), release: Promise.withResolvers<undefined>() }
    const faultedPath = join(await realpath(home), '.agents')
    watcherHarness.pollFaults.push(fault)
    watcherHarness.pollGates.push({ path: faultedPath, gate })
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    const fiber = await ctx.plugin(SkillFileSystem, {
      arxHome: join(home, '.arx'),
      agentsHome: join(home, '.agents'),
      watch: true,
      watchPollIntervalMs: 10,
    })
    expect(await ctx.skills.list()).toEqual([])
    await gate.started.promise
    // The faulted poll is the only caller of the mode probe from here on. Absent and unreadable
    // are distinct classes, so the fault is a change and the provider re-resolves the root.
    const statsBefore = watcherHarness.statPaths.length
    gate.release.resolve(undefined)
    await vi.waitFor(() => { expect(watcherHarness.statPaths.length).toBeGreaterThan(statsBefore) })

    await vi.waitFor(() => {
      expect(watcherHarness.ancestorPolls.filter(polled => polled === faultedPath).length).toBeGreaterThanOrEqual(3)
    })
    await writeSkill(join(home, '.agents/skills'), 'after-fault')
    await vi.waitFor(async () => {
      expect((await ctx.skills.list()).map(skill => skill.name)).toEqual(['after-fault'])
    })
    await fiber.dispose()
  })

  it('settles an opening watcher when plugin disposal races its ready event', async () => {
    const home = await tempDir('skill-watch-opening-dispose')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'racing-skill')
    watcherHarness.deferredReady = 1
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    let provider!: InstanceType<typeof SkillFileSystem.FileSystemSkillProvider>
    const disposeProvider = ctx.skills.registerProvider((control) => {
      provider = new SkillFileSystem.FileSystemSkillProvider(ctx, control, {
        arxHome: join(home, '.arx'),
        agentsHome: join(home, '.agents'),
        watch: true,
        watchPollIntervalMs: 10,
        watchStabilityThresholdMs: 20,
      })
      return provider
    })

    const discovery = provider.list({})
    await vi.waitFor(() => { expect(watcherHarness.watchers).toHaveLength(1) })
    const first = watcherHarness.watchers[0]
    if (first === undefined) throw new Error('expected an opening root watcher')
    const disposal = provider.dispose()

    await expect(discovery).rejects.toThrow('skill-filesystem watcher disposed')
    await disposal
    disposeProvider()
    await settle()
    expect(first.closeCalls).toBeGreaterThan(0)
  })

  it('closes an opening watcher when disposal wins the mode probe', async () => {
    const home = await tempDir('skill-watch-probe-dispose')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'racing-skill')
    watcherHarness.deferredReady = 1
    const statGate: FakeStatGate = {
      started: Promise.withResolvers<undefined>(),
      release: Promise.withResolvers<undefined>(),
    }
    watcherHarness.statGates.push(statGate)
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    let provider!: InstanceType<typeof SkillFileSystem.FileSystemSkillProvider>
    const disposeProvider = ctx.skills.registerProvider((control) => {
      provider = new SkillFileSystem.FileSystemSkillProvider(ctx, control, {
        arxHome: join(home, '.arx'),
        agentsHome: join(home, '.agents'),
        watch: true,
        watchPollIntervalMs: 10,
        watchStabilityThresholdMs: 20,
      })
      return provider
    })

    const discovery = provider.list({})
    await statGate.started.promise
    const disposal = provider.dispose()
    statGate.release.resolve(undefined)

    await expect(discovery).rejects.toThrow('skill-filesystem watcher disposed')
    await disposal
    expect(watcherHarness.watchers).toHaveLength(1)
    expect(watcherHarness.watchers[0]?.closeCalls).toBeGreaterThan(0)
    disposeProvider()
  })

  it('contains an opening watcher rejection during provider teardown', async () => {
    const home = await tempDir('skill-watch-opening-reject')
    const root = join(home, '.arx/skills')
    await writeSkill(root, 'rejected-skill')
    watcherHarness.deferredReady = 1
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    let provider!: InstanceType<typeof SkillFileSystem.FileSystemSkillProvider>
    const disposeProvider = ctx.skills.registerProvider((control) => {
      provider = new SkillFileSystem.FileSystemSkillProvider(ctx, control, {
        arxHome: join(home, '.arx'),
        agentsHome: join(home, '.agents'),
        watch: true,
        watchPollIntervalMs: 10,
        watchStabilityThresholdMs: 20,
      })
      return provider
    })

    const discovery = provider.list({})
    await vi.waitFor(() => { expect(watcherHarness.watchers).toHaveLength(1) })
    const first = watcherHarness.watchers[0]
    if (first === undefined) throw new Error('expected an opening root watcher')
    first.emitter.emit('error', new Error('opening failed during disposal'))
    const disposal = provider.dispose()

    await expect(discovery).rejects.toThrow('opening failed during disposal')
    await disposal
    disposeProvider()
  })
})
