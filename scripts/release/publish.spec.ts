/** Publish failure classification, the run's rate-limit deadline, and the per-tarball retry loop. */

import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CommandResult } from './process.ts'
import { classifyPublishFailure, publishTarball, RateLimitDeadline, rateLimitPolicy } from './publish.ts'

const commands = vi.hoisted(() => ({
  publishes: [] as CommandResult[],
  views: [] as CommandResult[],
  published: 0,
  sleeps: [] as number[],
}))

vi.mock('./process.ts', async importOriginal => ({
  ...await importOriginal<typeof import('./process.ts')>(),
  attemptEchoed: () => {
    commands.published += 1
    return commands.publishes.shift() ?? failed('npm error code E500')
  },
  attempt: () => commands.views.shift() ?? failed('npm error code E404'),
}))

vi.mock('node:timers/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number) => {
    commands.sleeps.push(ms)
    return Promise.resolve()
  },
}))

describe('classifyPublishFailure', () => {
  it('treats E429 as rate limiting, not a short transient failure', () => {
    const output = 'npm error code E429\nnpm error 429 Too Many Requests - PUT https://registry.npmjs.org/@arx-ai%2farx-code-runtime'
    expect(classifyPublishFailure(output)).toBe('rate-limited')
  })

  it('retries a write the registry did not commit', () => {
    expect(classifyPublishFailure('npm error code E409\nnpm error 409 Conflict - Failed to save packument')).toBe('transient')
  })

  it('surfaces a rejected payload', () => {
    expect(classifyPublishFailure('npm error code E403\nnpm error 403 You cannot publish over the previously published versions')).toBe('rejected')
  })
})

describe('rateLimitPolicy', () => {
  it('converts whole minutes to milliseconds', () => {
    expect(rateLimitPolicy('15', '240')).toEqual({ waitMs: 900_000, deadlineMs: 14_400_000 })
  })

  it.each([
    [undefined, '300'],
    ['0', '300'],
    ['1.5', '300'],
    ['15', '-1'],
  ])('refuses wait %s with deadline %s', (wait, total) => {
    expect(() => rateLimitPolicy(wait, total)).toThrow(/positive whole number of minutes/)
  })

  it('refuses a wait longer than the deadline', () => {
    expect(() => rateLimitPolicy('30', '15')).toThrow(/must not exceed/)
  })
})

describe('RateLimitDeadline', () => {
  it('grants a wait only while it ends by the deadline counted from the start', () => {
    const start = 1_000_000
    const deadline = new RateLimitDeadline(rateLimitPolicy('15', '40'), start)
    expect(deadline.nextWait(start)).toBe(900_000)
    expect(deadline.nextWait(start + 25 * 60_000)).toBe(900_000)
    expect(deadline.nextWait(start + 25 * 60_000 + 1)).toBeUndefined()
  })
})

describe('publishTarball', () => {
  const directory = mkdtempSync(join(tmpdir(), 'arx-publish-spec-'))
  const tarball = join(directory, 'pkg-1.0.0.tgz')
  writeFileSync(tarball, 'tarball bytes')
  afterAll(() => { rmSync(directory, { recursive: true, force: true }) })
  const integrity = `sha512-${createHash('sha512').update('tarball bytes').digest('base64')}`
  const open = () => new RateLimitDeadline(rateLimitPolicy('15', '240'), Date.now())

  beforeEach(() => {
    commands.publishes = []
    commands.views = []
    commands.published = 0
    commands.sleeps = []
  })

  it('waits out rate limiting without spending the transient attempts', async () => {
    commands.publishes = [...Array.from({ length: 5 }, () => failed('npm error code E429')), succeeded('')]
    await publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')
    expect(commands.published).toBe(6)
    expect(commands.sleeps).toEqual(Array.from({ length: 5 }, () => 900_000))
  })

  it('fails with the progress once the next rate-limit wait passes the deadline', async () => {
    commands.publishes = [failed('npm error code E429')]
    const spent = new RateLimitDeadline(rateLimitPolicy('15', '15'), Date.now() - 1)
    await expect(publishTarball(tarball, 'pkg', '1.0.0', spent, '3 published and 1 already present before it'))
      .rejects.toThrow(/still rate limited at the run's deadline; 3 published and 1 already present before it\./)
    expect(commands.sleeps).toEqual([])
  })

  it('counts a reported failure as published when the registry holds the same integrity', async () => {
    commands.publishes = [failed('npm error code E409')]
    commands.views = [succeeded(JSON.stringify(integrity))]
    await publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')
    expect(commands.published).toBe(1)
  })

  it('waits out a rate-limited registry read before judging the write', async () => {
    commands.publishes = [failed('npm error code E409')]
    commands.views = [failed('npm error code E429'), succeeded(JSON.stringify(integrity))]
    await publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')
    expect(commands.published).toBe(1)
    expect(commands.sleeps).toEqual([900_000])
  })

  it('fails a rate-limited registry read once the next wait passes the deadline', async () => {
    commands.publishes = [failed('npm error code E409')]
    commands.views = [failed('npm error code E429')]
    const spent = new RateLimitDeadline(rateLimitPolicy('15', '15'), Date.now() - 1)
    await expect(publishTarball(tarball, 'pkg', '1.0.0', spent, '3 published and 1 already present before it'))
      .rejects.toThrow(/npm view pkg@1\.0\.0 is still rate limited at the run's deadline; 3 published and 1 already present before it\./)
    expect(commands.sleeps).toEqual([])
  })

  it('surfaces a registry read that failed for another reason', async () => {
    commands.publishes = [failed('npm error code E409')]
    commands.views = [failed('npm error code E401')]
    await expect(publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')).rejects.toThrow(/npm view pkg@1\.0\.0 failed/)
    expect(commands.sleeps).toEqual([])
  })

  it('backs off a transient failure and stops after four attempts', async () => {
    commands.publishes = Array.from({ length: 4 }, () => failed('npm error code E409'))
    await expect(publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')).rejects.toThrow(/npm publish pkg@1\.0\.0 failed/)
    expect(commands.published).toBe(4)
    expect(commands.sleeps).toEqual([2_000, 4_000, 8_000])
  })

  it('surfaces a rejected payload without a retry', async () => {
    commands.publishes = [failed('npm error code E403')]
    await expect(publishTarball(tarball, 'pkg', '1.0.0', open(), 'progress')).rejects.toThrow(/E403/)
    expect(commands.published).toBe(1)
    expect(commands.sleeps).toEqual([])
  })
})

function failed(stderr: string): CommandResult {
  return { status: 1, stdout: '', stderr }
}

function succeeded(stdout: string): CommandResult {
  return { status: 0, stdout, stderr: '' }
}
