import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@arx-ai/cordis'
import SessionStore, { SessionId } from '@arx-ai/arx-session'
import type { Session, SessionEvent } from '@arx-ai/arx-session'
import { resolveExampleLaunch } from '@arx-ai/arx-loader-smoke'
import JsonlSessionPersistence, { SessionLeaseError } from '@arx-ai/arx-session-persistence-jsonl'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import { logPath } from '../src/format.ts'
import { SessionLeases } from '../src/lease.ts'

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
  it('refuses a second backend while the first holds the session and admits it after the first closes', async () => {
    const root = await scratch()
    const id = SessionId('owned')
    const first = await mount(root)
    const second = await mount(root)
    try {
      await first.sessionPersistence.create(meta(id, WORK))
      await first.sessionPersistence.append(id, oneTurnLog())
      const lockPath = `${plainLog(root, id)}.lock`
      expect(await exists(lockPath)).toBe(true)

      const refused = await second.sessionPersistence.append(id, nextTurn(6)).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(SessionLeaseError)
      expect(refused).toMatchObject({ name: 'SessionLeaseError', kind: 'held', sessionId: id, lockPath })
      expect((refused as Error).message).toMatch(new RegExp(`^session "owned" is open for writing in another process: .*held by process ${String(process.pid)}`))
      await expect(second.sessionPersistence.prepare(id)).rejects.toMatchObject({ kind: 'held' })

      await first.fiber.dispose()
      expect(await exists(lockPath)).toBe(false)
      await second.sessionPersistence.append(id, nextTurn(6))
      expect((await second.sessionPersistence.load(id)).events.map(event => event.seq)).toEqual(seqs(8))
    } finally {
      await second.fiber.dispose()
      await first.fiber.dispose()
    }
    expect(await readdir(join(plainLog(root, id), '..'))).toEqual(['session.jsonl'])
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
      expect((refused as Error).message).toBe(`session "stale" changed on disk after this process read it; load the session again before writing it (log: ${plainLog(root, id)})`)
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

  it('closes cleanly after a reloaded backend adopts and disposes a Session it never wrote', async () => {
    const root = await scratch()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const first = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const session = ctx.sessions.prepare(SessionId('reloaded'), { meta: { cwd: WORK } })
    const detach = publish(ctx, session)
    try {
      session.append('turn/start', { turn: 1 })
      await ctx.sessions.flush(session)
      await first.dispose()
      const second = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
      await ctx.sessions.flush(session)
      detach()
      await second.dispose()
      expect(await readdir(join(plainLog(root, 'reloaded'), '..'))).toEqual(['session.jsonl'])
    } finally {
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
      expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
        expect.stringMatching(/^session-persistence-jsonl: releasing the writer lease of session "stuck-preparation" failed: /),
        expect.stringMatching(/^session-persistence-jsonl: releasing the writer lease of session "stuck-session" failed: /),
      ])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})

describe('SessionLeases', () => {
  it('rethrows an acquisition failure that is not contention', async () => {
    const root = await scratch()
    const leases = new SessionLeases(() => false)
    const write = vi.fn(async () => 1)
    await expect(leases.write(SessionId('nowhere'), join(root, 'missing', 'session.jsonl'), async () => {}, write))
      .rejects.toMatchObject({ code: 'ENOENT' })
    expect(write).not.toHaveBeenCalled()
  })

  it('reports every lease that close cannot release', async () => {
    const root = await scratch()
    const leases = new SessionLeases(() => false)
    const log = join(root, 'session.jsonl')
    await leases.write(SessionId('stuck'), log, async () => {}, async () => 1)
    await rm(`${log}.lock`)
    await mkdir(join(`${log}.lock`, 'blocker'), { recursive: true })

    const failure = await leases.close().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(1)
  })
})
