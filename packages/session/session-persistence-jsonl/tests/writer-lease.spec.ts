import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import type { FileLease } from '@arx-ai/arx-atomic-write'
import SessionStore, { SessionId } from '@arx-ai/arx-session'
import type { Session, SessionEvent } from '@arx-ai/arx-session'
import { resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'
import JsonlSessionPersistence, { SessionLeaseError } from '@arx-ai/arx-session-persistence-jsonl'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { logPath } from '../src/format.ts'
import { SessionLeases, type SessionLeaseHooks } from '../src/lease.ts'

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const writerScript = fileURLToPath(new URL('./fixtures/session-writer.ts', import.meta.url))
const WORK = join(tmpdir(), 'arx-writer-lease-work')
const roots: string[] = []

/** One reply line from the session-writer fixture. */
interface Reply {
  ok: boolean
  name?: string
  kind?: string
  message?: string
  events?: number
}

/** A separate Node process that runs one JSONL backend and answers commands. */
interface Writer {
  readonly child: ChildProcessByStdio<Writable, Readable, null>
  send(command: Record<string, unknown>): Promise<Reply>
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'arx-writer-lease-'))
  roots.push(root)
  return root
}

/** Persist a one-turn session through an in-process backend that is gone before the test starts its writers. */
async function seed(root: string, id: string): Promise<number> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root })
  try {
    await ctx.sessionPersistence.create(meta(id, WORK))
    await ctx.sessionPersistence.append(SessionId(id), oneTurnLog())
  } finally {
    await ctx.fiber.dispose()
  }
  return oneTurnLog().length
}

/** Read the stored log from a fresh in-process backend: its seqs, or the load failure. */
async function stored(root: string, id: string): Promise<{ seqs: number[] } | { error: string }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root })
  try {
    return { seqs: (await ctx.sessionPersistence.load(SessionId(id))).events.map(event => event.seq) }
  } catch (error) {
    return { error: String(error) }
  } finally {
    await ctx.fiber.dispose()
  }
}

function startWriter(root: string, id: string): Writer {
  const launch = resolveExampleLaunch({
    srcBin: writerScript,
    libBin: writerScript,
    tsconfigPath: join(repoRoot, 'tsconfig.json'),
    configArgs: [root, id],
  })
  const child = spawn(launch.command, launch.args, {
    cwd: repoRoot,
    env: { ...process.env, ...launch.env },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    child,
    async send(command) {
      child.stdin.write(`${JSON.stringify(command)}\n`)
      const next = await replies.next()
      if (next.done === true) throw new Error('session writer exited before replying')
      return JSON.parse(next.value) as Reply
    },
  }
}

/** Stop a writer through its own disposal, or kill it when it has already failed. */
async function stop(writer: Writer): Promise<void> {
  if (writer.child.exitCode !== null || writer.child.signalCode !== null) return
  const exited = once(writer.child, 'exit')
  try {
    await writer.send({ op: 'exit' })
  } finally {
    writer.child.stdin.end()
  }
  await exited
}

/** Kill a writer without disposal, as a crash does, and wait for its exit. */
async function crash(writer: Writer): Promise<void> {
  const exited = once(writer.child, 'exit')
  writer.child.kill('SIGKILL')
  await exited
}

function seqs(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index)
}

describe('JSONL writer lease across processes', () => {
  it('lets one resuming process own the session log and refuses a second live writer', async () => {
    const root = await scratch()
    const length = await seed(root, 'shared')
    const first = startWriter(root, 'shared')
    const second = startWriter(root, 'shared')
    let resumed: Reply[]
    let appended: Reply[]
    try {
      resumed = [await first.send({ op: 'resume' }), await second.send({ op: 'resume' })]
      appended = [await first.send({ op: 'append', turn: 2 }), await second.send({ op: 'append', turn: 2 })]
    } finally {
      await stop(first)
      await stop(second)
    }

    expect({ resumed, appended, log: await stored(root, 'shared') }).toEqual({
      resumed: [
        { ok: true, events: length + 1 },
        expect.objectContaining({ ok: false, name: 'SessionLeaseError', kind: 'held' }),
      ],
      appended: [{ ok: true }, { ok: false, message: 'no resumed session' }],
      log: { seqs: seqs(length + 3) },
    })
  }, 60_000)

  it('takes over the session log of a writer that died holding it', async () => {
    const root = await scratch()
    const length = await seed(root, 'orphaned')
    const dead = startWriter(root, 'orphaned')
    try {
      expect(await dead.send({ op: 'resume' })).toEqual({ ok: true, events: length + 1 })
    } finally {
      await crash(dead)
    }

    const next = startWriter(root, 'orphaned')
    try {
      expect(await next.send({ op: 'resume' })).toEqual({ ok: true, events: length + 1 })
      expect(await next.send({ op: 'append', turn: 2 })).toEqual({ ok: true })
    } finally {
      await stop(next)
    }
    expect(await stored(root, 'orphaned')).toEqual({ seqs: seqs(length + 3) })
  }, 60_000)
})

/** One in-process backend over `root`, storing plaintext so tests can write torn tails. */
async function mount(root: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  return ctx
}

/** Persist a one-turn session through a backend that closes, releasing its lease. */
async function seedPlain(root: string, id: string): Promise<void> {
  const ctx = await mount(root)
  try {
    await ctx.sessionPersistence.create(meta(id, WORK))
    await ctx.sessionPersistence.append(SessionId(id), oneTurnLog())
  } finally {
    await ctx.fiber.dispose()
  }
}

function plainLog(root: string, id: string): string {
  return logPath(root, WORK, SessionId(id), 'none')
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    // Only absence answers false; the assertion that follows reports any other state.
    return false
  }
}

/** Poll until `path` is gone: preparation and Session releases settle after the caller returns. */
async function waitForRemoval(path: string): Promise<void> {
  while (await exists(path)) await new Promise(resolve => setTimeout(resolve, 5))
}

function nextTurn(seq: number): SessionEvent[] {
  return [
    { type: 'turn/start', seq, time: seq, data: { turn: 2 } },
    { type: 'turn/end', seq: seq + 1, time: seq + 1, data: { turn: 2, reason: { kind: 'completed' } } },
  ] as SessionEvent[]
}

/** Publish a prepared or new Session the way the agent factory does, returning its detach. */
function publish(ctx: Context, session: Session): () => void {
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  return detach
}

describe('JSONL writer lease in one process', () => {
  it('refuses a second backend while the first holds the session and admits it once released', async () => {
    const root = await scratch()
    const id = SessionId('owned')
    await seedPlain(root, id)
    const first = await mount(root)
    const second = await mount(root)
    try {
      const preparation = await first.sessionPersistence.prepare(id)
      const lockPath = `${plainLog(root, id)}.lock`
      expect(await exists(lockPath)).toBe(true)

      const refused = await second.sessionPersistence.append(id, nextTurn(6)).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(SessionLeaseError)
      expect(refused).toMatchObject({ name: 'SessionLeaseError', kind: 'held', sessionId: id, lockPath })
      expect((refused as Error).message)
        .toMatch(new RegExp(`^session "owned" is open for writing by another backend in this process: .*held by process ${
          String(process.pid)} on host ".*"; close that backend first, or remove the lock file if that backend already closed$`))
      await expect(second.sessionPersistence.prepare(id)).rejects.toMatchObject({ kind: 'held' })

      preparation[Symbol.dispose]()
      await waitForRemoval(lockPath)
      await second.sessionPersistence.append(id, nextTurn(6))
      expect((await second.sessionPersistence.load(id)).events.map(event => event.seq)).toEqual(seqs(8))
    } finally {
      await second.fiber.dispose()
      await first.fiber.dispose()
    }
    expect(await readdir(join(plainLog(root, id), '..'))).toEqual(['session.jsonl'])
  })

  it('releases the lease after each write that no Session needs and checks the log cheaply when it takes it again', async () => {
    const root = await scratch()
    const id = SessionId('ownerless')
    const lockPath = `${plainLog(root, id)}.lock`
    const writer = await mount(root)
    const other = await mount(root)
    try {
      await writer.sessionPersistence.create(meta(id, WORK))
      await writer.sessionPersistence.append(id, oneTurnLog())
      expect(await exists(lockPath)).toBe(false)
      const backend = writer.sessionPersistence as JsonlSessionPersistence
      const reads = vi.spyOn(backend as unknown as { readPrefix: () => Promise<unknown> }, 'readPrefix')
      await writer.sessionPersistence.append(id, nextTurn(6))
      expect(reads).not.toHaveBeenCalled()

      await other.sessionPersistence.append(id, nextTurn(8))
      await expect(writer.sessionPersistence.append(id, nextTurn(8))).rejects.toMatchObject({ kind: 'changed' })
      expect(reads).toHaveBeenCalledOnce()

      expect((await writer.sessionPersistence.load(id)).events).toHaveLength(10)
      await writer.sessionPersistence.append(id, nextTurn(10))
      expect(reads).toHaveBeenCalledTimes(3)
      expect(await exists(lockPath)).toBe(false)
    } finally {
      await other.fiber.dispose()
      await writer.fiber.dispose()
    }
  })

  it('refuses a write whose cursor another writer made stale and leaves the lease free', async () => {
    const root = await scratch()
    const id = SessionId('stale')
    await seedPlain(root, id)
    const reader = await mount(root)
    try {
      expect((await reader.sessionPersistence.load(id)).events).toHaveLength(6)
      const writer = await mount(root)
      await writer.sessionPersistence.append(id, nextTurn(6))
      await writer.fiber.dispose()

      const refused = await reader.sessionPersistence.append(id, nextTurn(6)).catch((error: unknown) => error)
      expect(refused).toMatchObject({ name: 'SessionLeaseError', kind: 'changed', sessionId: id })
      expect((refused as Error).message).toBe('session "stale" on disk no longer ends where this process continues it: '
        + `another writer changed it, or a failed write left bytes behind; load the session again before writing it (log: ${plainLog(root, id)})`)
      expect(await exists(`${plainLog(root, id)}.lock`)).toBe(false)
    } finally {
      await reader.fiber.dispose()
    }
  })

  it('refuses to append past a torn tail that appeared after this backend read the log', async () => {
    const root = await scratch()
    const id = SessionId('torn-later')
    await seedPlain(root, id)
    const reader = await mount(root)
    try {
      await reader.sessionPersistence.load(id)
      await appendFile(plainLog(root, id), '{"type":"turn/start","seq":6,"ti')
      await expect(reader.sessionPersistence.append(id, nextTurn(6))).rejects.toMatchObject({ kind: 'changed' })
    } finally {
      await reader.fiber.dispose()
    }
  })

  it('repairs a torn tail only while the log is unchanged since the read that found it', async () => {
    const root = await scratch()
    const id = SessionId('torn-repair')
    await seedPlain(root, id)
    await appendFile(plainLog(root, id), '{"type":"turn/start","seq":6,"ti')
    const ctx = await mount(root)
    const backend = ctx.sessionPersistence as JsonlSessionPersistence
    try {
      const stale = await backend.loadStored(id)
      await appendFile(plainLog(root, id), 'me":1}')
      await expect(backend.commitRepair(stale!.meta, stale!.tornMarker, [])).rejects.toMatchObject({ kind: 'changed' })

      const current = await backend.loadStored(id)
      await backend.commitRepair(current!.meta, current!.tornMarker, [])
      expect((await backend.loadStored(id))!.tornMarker).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('appends repair closers to a log this backend has not written when the log continues them', async () => {
    const root = await scratch()
    const id = SessionId('closers')
    await seedPlain(root, id)
    const ctx = await mount(root)
    const backend = ctx.sessionPersistence as JsonlSessionPersistence
    try {
      await backend.commitRepair(meta(id, WORK), undefined, nextTurn(6))
      expect((await backend.loadStored(id))!.events.map(event => event.seq)).toEqual(seqs(8))
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('holds the lease for a preparation, releases it when abandoned, and keeps it while the Session is live', async () => {
    const root = await scratch()
    const id = SessionId('prepared')
    await seedPlain(root, id)
    const lockPath = `${plainLog(root, id)}.lock`
    const first = await mount(root)
    const second = await mount(root)
    try {
      const abandoned = await first.sessionPersistence.prepare(id)
      await expect(second.sessionPersistence.prepare(id)).rejects.toMatchObject({ kind: 'held' })
      abandoned[Symbol.dispose]()
      await waitForRemoval(lockPath)

      const preparation = await second.sessionPersistence.prepare(id)
      const detach = publish(second, preparation.session)
      preparation[Symbol.dispose]()
      await second.sessions.flush(preparation.session)
      expect(await exists(lockPath)).toBe(true)
      await expect(first.sessionPersistence.prepare(id)).rejects.toMatchObject({ kind: 'held' })

      detach()
      await waitForRemoval(lockPath)
      expect((await first.sessionPersistence.load(id)).events.map(event => event.type).at(-1)).toBe('session/end-seed')
    } finally {
      await second.fiber.dispose()
      await first.fiber.dispose()
    }
  })

  it('reports an absent session from prepare without taking a lease', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    try {
      await expect(ctx.sessionPersistence.prepare(SessionId('missing'))).rejects.toThrow(/not found/)
      expect(await readdir(root)).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ends the hold of a failed preparation, keeping the lease only for a live Session', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    try {
      const live = ctx.sessions.prepare(SessionId('live'), { meta: { cwd: WORK } })
      const detach = publish(ctx, live)
      live.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(live)
      await expect(ctx.sessionPersistence.prepare(live.id)).rejects.toThrow(/while it is live/)
      expect(await exists(`${plainLog(root, 'live')}.lock`)).toBe(true)
      detach()

      await seedPlain(root, 'corrupt')
      // A seq gap that a later turn end commits fails validation.
      await writeFile(plainLog(root, 'corrupt'), nextTurn(9).map(event => JSON.stringify(event)).join('\n') + '\n', { flag: 'a' })
      await expect(ctx.sessionPersistence.prepare(SessionId('corrupt'))).rejects.toThrow()
      expect(await exists(`${plainLog(root, 'corrupt')}.lock`)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('releases the lease of a Session disposed before its events reached storage once they do', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    try {
      const empty = ctx.sessions.prepare(SessionId('empty'), { meta: { cwd: WORK } })
      publish(ctx, empty)()
      const session = ctx.sessions.prepare(SessionId('short'), { meta: { cwd: WORK } })
      const detach = publish(ctx, session)
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      detach()
      const log = plainLog(root, 'short')
      while (!await exists(log)) await new Promise(resolve => setTimeout(resolve, 5))
      await waitForRemoval(`${log}.lock`)
      expect((await ctx.sessionPersistence.load(SessionId('short'))).events).toHaveLength(2)
      expect(await exists(plainLog(root, 'empty'))).toBe(false)
      expect(await exists(`${plainLog(root, 'empty')}.lock`)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('keeps the lease of a disposed Session until its buffered events are durable', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    try {
      const session = ctx.sessions.prepare(SessionId('draining'), { meta: { cwd: WORK } })
      const detach = publish(ctx, session)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      detach()
      await waitForRemoval(`${plainLog(root, 'draining')}.lock`)
      expect((await ctx.sessionPersistence.load(SessionId('draining'))).events.map(event => event.type))
        .toEqual(['turn/start', 'turn/end'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('takes the lease of a live Session when a reloaded backend loads and releases it once the Session is disposed', async () => {
    const root = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const first = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.prepare(SessionId('reloaded'), { meta: { cwd: WORK } })
    const detach = publish(ctx, session)
    const lockPath = `${plainLog(root, 'reloaded')}.lock`
    const other = await mount(root)
    try {
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      await first.dispose()

      // The reloaded backend adopts the live Session and truncates this torn tail.
      await appendFile(plainLog(root, 'reloaded'), '{"type":"turn/end","seq":1,"ti')
      const second = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      while (!await exists(lockPath)) await new Promise(resolve => setTimeout(resolve, 5))
      await expect(other.sessionPersistence.prepare(session.id)).rejects.toMatchObject({ kind: 'held' })
      await ctx.sessions.flush(session)
      detach()
      await waitForRemoval(lockPath)
      await second.dispose()
      expect(await readdir(join(plainLog(root, 'reloaded'), '..'))).toEqual(['session.jsonl'])
      expect((await other.sessionPersistence.inspect(session.id)).events.map(event => event.type))
        .toEqual(['turn/start', 'turn/end'])
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('releases the lease a reloaded backend took once its Session is disposed without another write', async () => {
    const root = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const first = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.prepare(SessionId('idle-reload'), { meta: { cwd: WORK } })
    const detach = publish(ctx, session)
    const lockPath = `${plainLog(root, 'idle-reload')}.lock`
    try {
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      await first.dispose()
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      while (!await exists(lockPath)) await new Promise(resolve => setTimeout(resolve, 5))
      detach()
      await waitForRemoval(lockPath)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a live Session whose lease another writer took while its backend reloaded', async () => {
    const root = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const first = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.prepare(SessionId('taken'), { meta: { cwd: WORK } })
    const detach = publish(ctx, session)
    const other = await mount(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      await first.dispose()
      const preparation = await other.sessionPersistence.prepare(session.id)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      await vi.waitFor(() => { expect(warn).toHaveBeenCalled() })
      expect(String(warn.mock.calls[0]?.[0]))
        .toMatch(/^session-persistence-jsonl: taking the writer lease of live session "taken" failed: SessionLeaseError: /)
      preparation[Symbol.dispose]()
      detach()
    } finally {
      await other.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('refuses to append after bytes a failed write left and keeps the lease of its live Session', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    const reader = await mount(root)
    try {
      const session = ctx.sessions.prepare(SessionId('rolled'), { meta: { cwd: WORK } })
      const detach = publish(ctx, session)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      const log = plainLog(root, 'rolled')
      const backend = ctx.sessionPersistence as unknown as { appendLines: (...args: unknown[]) => Promise<void> }
      // A write whose rollback also failed leaves a partial record behind.
      vi.spyOn(backend, 'appendLines').mockImplementationOnce(async () => {
        await appendFile(log, '{"type":"turn/end","seq":1,"ti')
        throw new Error('injected write and rollback failure')
      })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      await expect(ctx.sessions.flush(session)).rejects.toThrow('injected write and rollback failure')
      await expect(ctx.sessions.flush(session)).rejects.toMatchObject({ name: 'SessionLeaseError', kind: 'changed' })

      expect(await exists(`${log}.lock`)).toBe(true)
      // Only the first event is stored; inspection closes the open turn in memory.
      const stored = (await reader.sessionPersistence.inspect(session.id)).events
      expect(stored.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
      expect(stored[1]).toMatchObject({ data: { reason: { kind: 'interrupted' } } })
      expect((await readFile(log, 'utf8')).endsWith('"seq":1,"ti')).toBe(true)
      detach()
      await waitForRemoval(`${log}.lock`)
    } finally {
      await reader.fiber.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reports a lease that cannot be released without failing the caller', async () => {
    const root = await scratch()
    const ctx = await mount(root)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    try {
      await seedPlain(root, 'stuck-preparation')
      const preparation = await ctx.sessionPersistence.prepare(SessionId('stuck-preparation'))
      const preparedLock = `${plainLog(root, 'stuck-preparation')}.lock`
      await rm(preparedLock)
      await mkdir(join(preparedLock, 'blocker'), { recursive: true })
      preparation[Symbol.dispose]()

      const session = ctx.sessions.prepare(SessionId('stuck-session'), { meta: { cwd: WORK } })
      const detach = publish(ctx, session)
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      const sessionLock = `${plainLog(root, 'stuck-session')}.lock`
      await rm(sessionLock)
      await mkdir(join(sessionLock, 'blocker'), { recursive: true })
      detach()

      await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(2) })

      // A durable public append resolves although its lease cannot be released afterwards.
      await seedPlain(root, 'stuck-append')
      const appendLock = `${plainLog(root, 'stuck-append')}.lock`
      const backend = ctx.sessionPersistence as unknown as { appendLines: (...args: unknown[]) => Promise<void> }
      const appendLines = backend.appendLines.bind(backend)
      vi.spyOn(backend, 'appendLines').mockImplementationOnce(async (...args: unknown[]) => {
        await appendLines(...args)
        await rm(appendLock)
        await mkdir(join(appendLock, 'blocker'), { recursive: true })
      })
      await ctx.sessionPersistence.append(SessionId('stuck-append'), nextTurn(6))

      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringMatching(/^session-persistence-jsonl: releasing the writer lease of session "stuck-preparation" failed: /),
        expect.stringMatching(/^session-persistence-jsonl: releasing the writer lease of session "stuck-session" failed: /),
        expect.stringMatching(
          /^session-persistence-jsonl: the write to session "stuck-append" is durable, but releasing its writer lease failed: /,
        ),
      ])
      // The failed releases kept their leases; disposal releases them once the lock files are removable.
      await rm(preparedLock, { recursive: true })
      await rm(sessionLock, { recursive: true })
      await rm(appendLock, { recursive: true })
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('SessionLeases', () => {
  const hooks = (live: (id: SessionId) => boolean = () => false, warn: (message: string) => void = () => {}): SessionLeaseHooks => ({
    isLive: live,
    revision: async path => String((await stat(path)).size),
    exists,
    end: async path => ({ revision: String((await stat(path)).size), nextSeq: 1 }),
    warn,
  })

  /** Replace a lease file with a directory, which a lease cannot read or remove. */
  async function block(lockPath: string): Promise<void> {
    await rm(lockPath)
    await mkdir(join(lockPath, 'blocker'), { recursive: true })
  }

  it('rethrows an acquisition failure that is not contention', async () => {
    const root = await scratch()
    const leases = new SessionLeases(hooks())
    const write = vi.fn(async () => 1)
    await expect(leases.write(SessionId('nowhere'), join(root, 'missing', 'session.jsonl'), async () => {}, write))
      .rejects.toMatchObject({ code: 'ENOENT' })
    expect(write).not.toHaveBeenCalled()
  })

  it('reports every lease that close cannot release', async () => {
    const root = await scratch()
    const leases = new SessionLeases(hooks())
    const log = join(root, 'session.jsonl')
    await leases.pin(SessionId('stuck'), log)
    await block(`${log}.lock`)

    const failure = await leases.close().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(1)
  })

  it('releases every lease at close without waiting for another session\'s release', async () => {
    const root = await scratch()
    const leases = new SessionLeases(hooks())
    const first = SessionId('first')
    const second = SessionId('second')
    await leases.pin(first, join(root, 'first.jsonl'))
    await leases.pin(second, join(root, 'second.jsonl'))
    const slots = (leases as unknown as { slots: Map<SessionId, { lease: FileLease }> }).slots
    const firstLease = slots.get(first)?.lease
    const secondLease = slots.get(second)?.lease
    if (firstLease === undefined || secondLease === undefined) throw new Error('both sessions hold a lease')
    // The first release finishes only once the second has started, which a close that released in turn never reaches.
    let secondStarted = (): void => {}
    const started = new Promise<void>((resolve) => { secondStarted = resolve })
    const releaseFirst = firstLease.release.bind(firstLease)
    firstLease.release = async () => {
      await started
      await releaseFirst()
    }
    const releaseSecond = secondLease.release.bind(secondLease)
    secondLease.release = async () => {
      secondStarted()
      await releaseSecond()
    }

    const outcome = await Promise.race([leases.close().then(() => 'closed'), delay(1_000).then(() => 'stalled')])
    expect(outcome).toBe('closed')
    expect(await readdir(root)).toEqual([])
  })

  it('keeps the lease of a live Session after a failed write and releases one nothing needs', async () => {
    const root = await scratch()
    const live = new Set<SessionId>([SessionId('live')])
    const warn = vi.fn()
    const leases = new SessionLeases(hooks(id => live.has(id), warn))
    const liveLog = join(root, 'live.jsonl')
    const idleLog = join(root, 'idle.jsonl')
    const failure = new Error('injected write failure')
    const failing = async (): Promise<number> => { throw failure }

    await expect(leases.write(SessionId('live'), liveLog, async () => {}, failing)).rejects.toBe(failure)
    expect(await exists(`${liveLog}.lock`)).toBe(true)
    await expect(leases.write(SessionId('idle'), idleLog, async () => {}, failing)).rejects.toBe(failure)
    expect(await exists(`${idleLog}.lock`)).toBe(false)

    await expect(leases.write(SessionId('idle'), idleLog, async () => {}, async () => {
      await block(`${idleLog}.lock`)
      throw failure
    })).rejects.toBe(failure)
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^the writer lease of session "idle" could not be released after a refused or failed write: /),
    )
    await rm(`${idleLog}.lock`, { recursive: true })
    const verify = vi.fn(async () => {})
    await leases.write(SessionId('idle'), idleLog, verify, async () => 1)
    await leases.write(SessionId('live'), liveLog, verify, async () => 1)
    expect(verify).toHaveBeenCalledTimes(2)
    live.clear()
    await leases.close()
  })

  it('keeps a lease whose check refused a write unverified while a live Session needs it or its release fails', async () => {
    const root = await scratch()
    const live = new Set<SessionId>([SessionId('live')])
    const leases = new SessionLeases(hooks(id => live.has(id)))
    const liveLog = join(root, 'live.jsonl')
    const idleLog = join(root, 'idle.jsonl')
    const changed = new Error('changed')
    const write = vi.fn(async () => 1)

    await expect(leases.write(SessionId('live'), liveLog, async () => { throw changed }, write)).rejects.toBe(changed)
    expect(await exists(`${liveLog}.lock`)).toBe(true)

    await expect(leases.write(SessionId('idle'), idleLog, async () => {
      await block(`${idleLog}.lock`)
      throw changed
    }, write)).rejects.toBe(changed)
    await rm(`${idleLog}.lock`, { recursive: true })
    expect(write).not.toHaveBeenCalled()

    const verify = vi.fn(async () => {})
    await leases.write(SessionId('live'), liveLog, verify, write)
    await leases.write(SessionId('idle'), idleLog, verify, write)
    expect(verify).toHaveBeenCalledTimes(2)
    live.clear()
    await leases.close()
  })

  it('reports a lease that a durable write could not release and keeps it for close', async () => {
    const root = await scratch()
    const log = join(root, 'session.jsonl')
    const warn = vi.fn()
    const leases = new SessionLeases(hooks(() => false, warn))
    await writeFile(log, 'x')
    await leases.write(SessionId('kept'), log, async () => {}, async () => {
      await block(`${log}.lock`)
      return 1
    })
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/^the write to session "kept" is durable, but releasing its writer lease failed: /),
    )
    await expect(leases.close()).rejects.toBeInstanceOf(AggregateError)
    await rm(`${log}.lock`, { recursive: true })
    await leases.close()
  })

  it('leaves no release pending for a Session disposed while its write was in flight', async () => {
    const root = await scratch()
    const id = SessionId('racing')
    const log = join(root, 'session.jsonl')
    await writeFile(log, 'x')
    let live = true
    const leases = new SessionLeases(hooks(() => live))
    let finish!: () => void
    const written = new Promise<void>((resolve) => { finish = resolve })
    const inFlight = leases.write(id, log, async () => {}, async () => {
      await written
      return 1
    })
    while (!await exists(`${log}.lock`)) await new Promise(resolve => setTimeout(resolve, 5))
    live = false
    const retired = leases.retire(id, 3)
    finish()
    await inFlight
    await retired
    expect(await exists(`${log}.lock`)).toBe(false)

    await leases.write(id, log, async () => {}, async () => 4)
    expect(await exists(`${log}.lock`)).toBe(false)
  })

  it('releases a disposed Session whose last write failed, since no final write will follow', async () => {
    const root = await scratch()
    const id = SessionId('failed-init')
    const log = join(root, 'session.jsonl')
    let live = true
    const leases = new SessionLeases(hooks(() => live))
    await expect(leases.write(id, log, async () => {}, async () => { throw new Error('ENOSPC') })).rejects.toThrow('ENOSPC')
    expect(await exists(`${log}.lock`)).toBe(true)
    live = false
    await leases.retire(id, 7)
    expect(await exists(`${log}.lock`)).toBe(false)
    await leases.retire(SessionId('never-written'), 1)
  })

  it('takes the lease of an already live Session at once and verifies the log at its first write', async () => {
    const root = await scratch()
    const id = SessionId('adopted')
    const log = join(root, 'session.jsonl')
    const leases = new SessionLeases(hooks(() => true))
    await leases.adopt(SessionId('unwritten'), join(root, 'unwritten.jsonl'))
    expect(await exists(join(root, 'unwritten.jsonl.lock'))).toBe(false)

    await writeFile(log, 'x')
    await leases.adopt(id, log)
    expect(await exists(`${log}.lock`)).toBe(true)
    await leases.adopt(id, log)
    const verify = vi.fn(async () => {})
    await leases.write(id, log, verify, async () => 1)
    await leases.write(id, log, verify, async () => 2)
    expect(verify).toHaveBeenCalledOnce()

    const otherLog = join(root, 'other.jsonl')
    await writeFile(otherLog, 'x')
    await leases.adopt(SessionId('other'), otherLog)
    await expect(leases.write(SessionId('other'), otherLog, async () => { throw new Error('changed') }, async () => 1))
      .rejects.toThrow('changed')
    // The Session is live, so the refused write keeps its lease.
    expect(await exists(`${otherLog}.lock`)).toBe(true)
    await leases.close()
  })

  it('releases a disposed Session whose first write after a reload was refused', async () => {
    const root = await scratch()
    const id = SessionId('refused-after-reload')
    const log = join(root, 'session.jsonl')
    await writeFile(log, 'x')
    let live = true
    const leases = new SessionLeases(hooks(() => live))
    await leases.adopt(id, log)
    await expect(leases.write(id, log, async () => { throw new Error('changed') }, async () => 2)).rejects.toThrow('changed')
    expect(await exists(`${log}.lock`)).toBe(true)
    live = false
    await leases.retire(id, 3)
    expect(await exists(`${log}.lock`)).toBe(false)
  })

  it('releases at once the unverified lease of a disposed Session that a reloaded backend never wrote', async () => {
    const root = await scratch()
    const id = SessionId('never-wrote')
    const log = join(root, 'session.jsonl')
    await writeFile(log, 'x')
    let live = true
    const leases = new SessionLeases(hooks(() => live))
    await leases.adopt(id, log)
    live = false
    await leases.retire(id, 5)
    expect(await exists(`${log}.lock`)).toBe(false)
  })

  it('names a holder in another process when the lock record is foreign or unreadable', async () => {
    const root = await scratch()
    const leases = new SessionLeases(hooks())
    const foreign = join(root, 'foreign.jsonl')
    // This pid and host, but another boot, as a container that restarted with its hostname and pid 1.
    await writeFile(`${foreign}.lock`, `${JSON.stringify({
      pid: process.pid, host: hostname(), platform: process.platform, bootTime: 0, nonce: 'n',
      bootId: 'another-boot', pidNamespace: null, timeNamespace: null, start: null,
    })}\n`)
    await expect(leases.write(SessionId('foreign'), foreign, async () => {}, async () => 1))
      .rejects.toThrow(/^session "foreign" is open for writing in another process: /)
    const unreadable = join(root, 'unreadable.jsonl')
    await writeFile(`${unreadable}.lock`, 'holder\n')
    await expect(leases.write(SessionId('unreadable'), unreadable, async () => {}, async () => 1))
      .rejects.toThrow(/^session "unreadable" is open for writing in another process: /)
  })

  it('records no log end for a write that does not know where the log ends', async () => {
    const root = await scratch()
    const id = SessionId('truncated')
    const log = join(root, 'session.jsonl')
    await writeFile(log, 'x')
    const leases = new SessionLeases(hooks())
    await leases.write(id, log, async () => {}, async () => undefined)
    const verify = vi.fn(async () => {})
    await leases.write(id, log, verify, async () => 1)
    expect(verify).toHaveBeenCalledWith(undefined)
    await leases.write(id, log, verify, async () => 2)
    expect(verify).toHaveBeenLastCalledWith({ revision: '1', nextSeq: 1 })
  })
})
