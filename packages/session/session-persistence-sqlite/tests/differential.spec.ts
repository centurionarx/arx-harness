import { afterEach, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { Context } from '@arx-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { CallId, type StreamChunk } from '@arx-ai/arx-llm'
import SessionStore, { type SessionEvent, type SessionHeader } from '@arx-ai/arx-session'
import type { SessionPersistence } from '@arx-ai/arx-session-persistence'
import SessionPersistenceJsonl from '@arx-ai/arx-session-persistence-jsonl'
import SessionPersistenceSqlite from '@arx-ai/arx-session-persistence-sqlite'
import { meta } from '../../session-persistence/tests/contract.ts'
import { testSql } from './test-sql.ts'

type BackendName = 'jsonl-zstd' | 'sqlite'

interface MountedBackend {
  readonly persistence: SessionPersistence
  dispose(): Promise<void>
}

/**
 * Case budgets measured on the native Windows lane, where two of these cases
 * timed out during a 97-second runner stall on 2026-11-30. A floor is the
 * case's slowest green run on that lane plus that stall, rounded up to 30
 * seconds: the randomized case took up to 24 seconds there and every other
 * case up to 4. Each case takes the larger of its floor and
 * `ARX_COVERAGE_TEST_TIMEOUT_MS`, so the lane can raise a budget but not lower it.
 */
const LANE_TIMEOUT_MS = Number.parseInt(process.env.ARX_COVERAGE_TEST_TIMEOUT_MS ?? '', 10)
const LANE_FLOOR_MS = Number.isSafeInteger(LANE_TIMEOUT_MS) ? LANE_TIMEOUT_MS : 0
const CASE_TIMEOUT_MS = Math.max(120_000, LANE_FLOOR_MS)
const RANDOMIZED_CASE_TIMEOUT_MS = Math.max(150_000, LANE_FLOOR_MS)

const directories: string[] = []
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function freshDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

async function mount(name: BackendName, root: string): Promise<MountedBackend> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  switch (name) {
    case 'jsonl-zstd': {
      const fiber = await ctx.plugin(SessionPersistenceJsonl, { root: join(root, 'jsonl') })
      return { persistence: ctx.sessionPersistence, dispose: async () => { await fiber.dispose() } }
    }
    case 'sqlite': {
      const fiber = await ctx.plugin(SessionPersistenceSqlite, { path: join(root, 'sessions.db') })
      return { persistence: ctx.sessionPersistence, dispose: async () => { await fiber.dispose() } }
    }
  }
}

function closedChunkLog(
  entries: readonly { readonly chunk: StreamChunk; readonly time: number; readonly ignorable?: true }[],
): SessionEvent[] {
  const chunks = entries.map(({ chunk, time, ignorable }, index): SessionEvent => ({
    type: 'assistant/chunk',
    seq: index + 2,
    time,
    data: { turn: 1, step: 1, chunk },
    ...ignorable === true ? { ignorable } : {},
  }))
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    { type: 'step/start', seq: 1, time: 2, data: { turn: 1, step: 1 } },
    ...chunks,
    { type: 'step/end', seq: chunks.length + 2, time: 3, data: { turn: 1, step: 1 } },
    {
      type: 'turn/end',
      seq: chunks.length + 3,
      time: 4,
      data: { turn: 1, reason: { kind: 'completed' } },
    },
  ]
}

function packingMatrixLog(): SessionEvent[] {
  const entries: { chunk: StreamChunk; time: number; ignorable?: true }[] = [
    ...Array.from({ length: 5 }, (_, index) => ({
      chunk: { type: 'text-delta' as const, index: 0, text: `text-${index}` },
      time: 1_000 + index,
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      chunk: { type: 'reasoning-delta' as const, index: 1, text: `reason-${index}` },
      time: 990 - index,
    })),
    ...Array.from({ length: 4 }, (_, index) => ({
      chunk: {
        type: 'tool-call-delta' as const,
        index: 2,
        id: CallId('named-call'),
        name: 'write',
        argumentsDelta: `{${index}`,
      },
      time: 2_000 + index,
    })),
    ...Array.from({ length: 3 }, (_, index) => ({
      chunk: {
        type: 'tool-call-delta' as const,
        index: 3,
        id: CallId('unnamed-call'),
        argumentsDelta: `${index}}`,
      },
      time: 3_000 + index,
    })),
    { chunk: { type: 'block-start', index: 4, blockType: 'text' }, time: 4_000 },
    { chunk: { type: 'text-delta', index: 4, text: 'short-a' }, time: 4_001 },
    { chunk: { type: 'text-delta', index: 4, text: 'short-b' }, time: 4_002 },
    { chunk: { type: 'text-delta', index: 5, text: 'scalar-envelope' }, time: 4_003, ignorable: true },
    { chunk: { type: 'finish', reason: { kind: 'stop' } }, time: 4_004 },
  ]
  return closedChunkLog(entries)
}

function storageTagCollisionLog(): SessionEvent[] {
  return [
    { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } },
    ...['text-chunks', 'reasoning-chunks', 'tool-call-chunks'].map((type, index) => ({
      type,
      seq: index + 1,
      time: index + 2,
      data: { future: true },
      ignorable: true as const,
    }) as unknown as SessionEvent),
    { type: 'turn/end', seq: 4, time: 5, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
}

function batches(events: readonly SessionEvent[], sizes: readonly number[]): SessionEvent[][] {
  const result: SessionEvent[][] = []
  let offset = 0
  let index = 0
  while (offset < events.length) {
    const size = sizes[index % sizes.length] as number
    result.push(events.slice(offset, offset + size))
    offset += size
    index += 1
  }
  return result
}

async function writeLog(
  persistence: SessionPersistence,
  header: SessionHeader,
  events: readonly SessionEvent[],
  sizes: readonly number[],
): Promise<void> {
  await persistence.create(header)
  for (const batch of batches(events, sizes)) {
    await persistence.append(header.id, batch)
  }
}

async function verifyReads(
  name: BackendName,
  persistence: SessionPersistence,
  header: SessionHeader,
  events: readonly SessionEvent[],
  label: string = name,
): Promise<void> {
  expect(await persistence.inspect(header.id), label).toEqual({ meta: header, events })
  // SQLite seeks each suffix through packed rows, so every start is a
  // distinct read. JSONL has no seek read: every start re-reads the whole
  // log and slices it, so its first and past-the-end starts cover it.
  const fromSeqs = name === 'sqlite'
    ? Array.from({ length: events.length + 2 }, (_, fromSeq) => fromSeq)
    : [0, events.length + 1]
  for (const fromSeq of fromSeqs) {
    expect((await persistence.readFrom(header.id, fromSeq)).events, `${label} seq ${fromSeq}`)
      .toEqual(events.slice(fromSeq))
  }
}

async function verifyBackend(
  name: BackendName,
  root: string,
  events: readonly SessionEvent[],
  sizes: readonly number[],
): Promise<void> {
  const header = { ...meta('differential', '/work'), delegationDepth: 0 }
  let mounted = await mount(name, root)
  try {
    await writeLog(mounted.persistence, header, events, sizes)
    expect(await mounted.persistence.list(), name).toEqual([header])
    const revision = (await mounted.persistence.listSnapshots())[0]?.revision
    await verifyReads(name, mounted.persistence, header, events)
    expect((await mounted.persistence.listSnapshots())[0]?.revision, name).toBe(revision)
  } finally {
    await mounted.dispose()
  }

  mounted = await mount(name, root)
  try {
    expect(await mounted.persistence.inspect(header.id), `${name} reopen`).toEqual({ meta: header, events })
  } finally {
    await mounted.dispose()
  }
}

const streamChunkArbitrary: fc.Arbitrary<StreamChunk> = fc.oneof(
  fc.record({ type: fc.constant<'text-delta'>('text-delta'), index: fc.nat(2), text: fc.string() }),
  fc.record({ type: fc.constant<'reasoning-delta'>('reasoning-delta'), index: fc.nat(2), text: fc.string() }),
  fc.record({
    type: fc.constant<'tool-call-delta'>('tool-call-delta'),
    index: fc.nat(2),
    id: fc.constantFrom(CallId('call-1'), CallId('call-2')),
    argumentsDelta: fc.string(),
  }),
  fc.record({
    type: fc.constant<'tool-call-delta'>('tool-call-delta'),
    index: fc.nat(2),
    id: fc.constantFrom(CallId('call-1'), CallId('call-2')),
    name: fc.constantFrom('read', 'write'),
    argumentsDelta: fc.string(),
  }),
  fc.record({
    type: fc.constant<'block-start'>('block-start'),
    index: fc.nat(2),
    blockType: fc.constant<'text'>('text'),
  }),
  fc.record({ type: fc.constant<'finish'>('finish'), reason: fc.constant({ kind: 'stop' as const }) }),
)

const randomWorkload = fc.record({
  entries: fc.array(fc.record({
    chunk: streamChunkArbitrary,
    time: fc.oneof(
      { weight: 4, arbitrary: fc.integer({ min: 0, max: 10_000 }) },
      { weight: 1, arbitrary: fc.integer({ min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }) },
    ),
    ignorable: fc.option(fc.constant<true>(true), { nil: undefined }),
  }), { maxLength: 30 }),
  batchSizes: fc.array(fc.integer({ min: 1, max: 8 }), { minLength: 1, maxLength: 8 }),
}).map(({ entries, batchSizes }) => ({
  events: JSON.parse(JSON.stringify(closedChunkLog(entries.map(({ chunk, time, ignorable }) => ({
    chunk,
    time,
    ...ignorable === true ? { ignorable } : {},
  }))))) as SessionEvent[],
  batchSizes,
}))

describe('SQLite cross-backend differential behavior', { timeout: CASE_TIMEOUT_MS }, () => {
  it('preserves ignorable logical events whose names match physical storage tags', async () => {
    const events = storageTagCollisionLog()
    const directory = await freshDirectory('arx-sqlite-storage-tag-collision-')
    const root = join(directory, 'sqlite')
    await verifyBackend('sqlite', root, events, [2, 1])
    const db = new DatabaseSync(join(root, 'sessions.db'), { readOnly: true })
    try {
      expect(db.prepare(testSql('count-physical-types')).all()).toEqual([])
      expect(db.prepare(testSql('count-ignorable-events')).get()).toEqual({ count: 3 })
    } finally {
      db.close()
    }
  })

  it('matches JSONL/Zstandard for every packed kind, scalar fallback, suffix, partition, and reopen', async () => {
    const events = packingMatrixLog()
    for (const [partitionIndex, sizes] of [[events.length], [1], [2, 1, 5, 3]].entries()) {
      const directory = await freshDirectory(`arx-sqlite-matrix-${partitionIndex}-`)
      for (const name of ['jsonl-zstd', 'sqlite'] as const) {
        const root = join(directory, name)
        await verifyBackend(name, root, events, sizes)
        if (name === 'sqlite') {
          const db = new DatabaseSync(join(root, 'sessions.db'), { readOnly: true })
          try {
            expect(db.prepare(testSql('count-physical-types')).all()).toEqual([
              [
                { type: 'reasoning-chunks', count: 1 },
                { type: 'text-chunks', count: 1 },
                { type: 'tool-call-chunks', count: 2 },
              ],
              [],
              [
                { type: 'reasoning-chunks', count: 1 },
                { type: 'text-chunks', count: 1 },
                { type: 'tool-call-chunks', count: 1 },
              ],
            ][partitionIndex])
            expect(db.prepare(testSql('count-ignorable-events')).get())
              .toEqual({ count: 1 })
          } finally {
            db.close()
          }
        }
      }
    }
  })

  it('matches JSONL/Zstandard across randomized logical logs and append partitions', async () => {
    // One store per backend holds every case as its own session, so a case
    // pays for its writes and reads rather than for four plugin mounts.
    // Listing, revisions, and reopening run once over all sessions because a
    // JSONL listing reads the header of, and stats, every stored log.
    const directory = await freshDirectory('arx-sqlite-property-')
    const names = ['jsonl-zstd', 'sqlite'] as const
    const written: { readonly header: SessionHeader; readonly events: readonly SessionEvent[] }[] = []
    const mounted: MountedBackend[] = []
    try {
      for (const name of names) mounted.push(await mount(name, join(directory, name)))
      let run = 0
      await fc.assert(fc.asyncProperty(randomWorkload, async ({ events, batchSizes }) => {
        const header = { ...meta(`differential-${run++}`, '/work'), delegationDepth: 0 }
        for (const [index, name] of names.entries()) {
          await writeLog(mounted[index]!.persistence, header, events, batchSizes)
          await verifyReads(name, mounted[index]!.persistence, header, events)
        }
        written.push({ header, events })
      }), { numRuns: 100, seed: 0x5A17E })
    } finally {
      for (const backend of mounted.splice(0)) await backend.dispose()
    }

    const byId = (a: { readonly id: string }, b: { readonly id: string }): number => a.id.localeCompare(b.id)
    const headers = written.map(({ header }) => header).sort(byId)
    for (const name of names) {
      const reopened = await mount(name, join(directory, name))
      try {
        const revisions = async (): Promise<unknown[]> => (await reopened.persistence.listSnapshots())
          .map(({ header, revision }) => ({ id: header.id, revision })).sort(byId)
        const before = await revisions()
        expect((await reopened.persistence.list()).sort(byId), `${name} reopen`).toEqual(headers)
        for (const { header, events } of written) {
          await verifyReads(name, reopened.persistence, header, events, `${name} reopen ${header.id}`)
        }
        expect(await revisions(), `${name} reopen revisions`).toEqual(before)
      } finally {
        await reopened.dispose()
      }
    }
  }, RANDOMIZED_CASE_TIMEOUT_MS)

})
