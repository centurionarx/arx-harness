/**
 * Publish one packed release family from the tarballs the pack step produced.
 *
 * Publication is decided per package against the registry, never from a list of
 * "what this release includes": a version the registry lacks is published, a
 * version whose published tarball has the same integrity is skipped, and a
 * version whose published tarball differs fails the run — that last case means
 * the content changed without a version bump
 * ([rationale](../../.agents/notes/implemented/process/2026-08-10-npm-release-sequences.md)).
 *
 * Skipping on identical integrity is what makes re-running the publish step over
 * the same artifact safe.
 *
 * The registry limits how many packages one account creates in a window and
 * answers `E429` past it, to a write or to a read. The run then waits `--rate-limit-wait-minutes` before
 * each retry while the wait ends within `--rate-limit-deadline-minutes` of the
 * run's start, and fails with the count published so far once it would not
 * ([rationale](../../.agents/notes/implemented/bug-fix/2026-12-11-release-publish-waits-out-the-registry-rate-limit.md)).
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { releaseFamily } from './families.ts'
import { attempt, attemptEchoed, isEntry } from './process.ts'
import { packedIdentity, readPublishOrder } from './tarball.ts'

/**
 * Registry codes that answer a write which did not settle, rather than a
 * rejection of what was sent. `E409 Failed to save packument` is the one this
 * sequence actually hits: publishing several packages in a row can outrun the
 * registry's own processing. A rejected payload (`E403` over an existing
 * version, a malformed manifest) never clears on a retry and must surface.
 */
const TRANSIENT_PUBLISH_CODES = ['E409', 'E500', 'E502', 'E503', 'E504', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'] as const

/** The registry's answer to a client that exceeded its request rate. */
const RATE_LIMIT_CODE = 'E429'

/** How a failed `npm publish` is handled. */
export type PublishFailure = 'rate-limited' | 'transient' | 'rejected'

/** How long the run waits out registry rate limiting. */
export interface RateLimitPolicy {
  /** Wait before each retry of a rate-limited command. */
  readonly waitMs: number
  /** Time after the run's start by which every rate-limit wait must end. */
  readonly deadlineMs: number
}

/** How many times one tarball's publish is attempted before the run fails. */
const PUBLISH_ATTEMPTS = 4

/**
 * Shortest gap between two publishes, and the first retry backoff.
 *
 * The registry needs a moment to commit a packument before the next write; back
 * to back publishes are what produce `E409`.
 */
const PUBLISH_SPACING_MS = 2_000

/** What the registry knows about one version. */
type RegistryState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly integrity: string }

/**
 * Classify a failed publish by the npm error code in its output.
 * @param output - combined npm output.
 * @returns `rate-limited` for `E429`, `transient` for a write the registry did
 * not commit, and `rejected` for anything a retry cannot clear.
 */
export function classifyPublishFailure(output: string): PublishFailure {
  if (output.includes(`code ${RATE_LIMIT_CODE}`)) return 'rate-limited'
  if (TRANSIENT_PUBLISH_CODES.some(code => output.includes(`code ${code}`))) return 'transient'
  return 'rejected'
}

/**
 * Parse one whole-minute command-line option.
 * @param flag - option name, for the error message.
 * @param value - option value.
 * @returns The duration in milliseconds.
 */
function minutesOption(flag: string, value: string | undefined): number {
  if (value === undefined || !/^[1-9]\d*$/.test(value)) {
    throw new Error(`${flag} must be a positive whole number of minutes, got ${value ?? 'nothing'}`)
  }
  return Number(value) * 60_000
}

/**
 * Resolve the rate-limit options into a policy.
 * @param waitMinutes - `--rate-limit-wait-minutes` value.
 * @param deadlineMinutes - `--rate-limit-deadline-minutes` value.
 * @returns The policy; the wait never exceeds the deadline.
 */
export function rateLimitPolicy(waitMinutes: string | undefined, deadlineMinutes: string | undefined): RateLimitPolicy {
  const waitMs = minutesOption('--rate-limit-wait-minutes', waitMinutes)
  const deadlineMs = minutesOption('--rate-limit-deadline-minutes', deadlineMinutes)
  if (waitMs > deadlineMs) throw new Error('--rate-limit-wait-minutes must not exceed --rate-limit-deadline-minutes')
  return { waitMs, deadlineMs }
}

/**
 * The rate-limit deadline of one run, shared by every tarball it publishes.
 * It counts wall-clock time from the run's start, so registry calls and
 * rejected attempts use it up as well as the waits.
 */
export class RateLimitDeadline {
  private readonly endMs: number

  /**
   * @param policy - wait per retry and deadline.
   * @param startMs - the run's start, in epoch milliseconds.
   */
  constructor(private readonly policy: RateLimitPolicy, startMs: number) {
    this.endMs = startMs + policy.deadlineMs
  }

  /**
   * Decide whether one more wait fits.
   * @param nowMs - the current time, in epoch milliseconds.
   * @returns The wait in milliseconds, or undefined when it would end after the deadline.
   */
  nextWait(nowMs: number): number | undefined {
    return nowMs + this.policy.waitMs > this.endMs ? undefined : this.policy.waitMs
  }
}

/**
 * The subresource integrity string npm records for a tarball.
 * @param tarball - absolute tarball path.
 * @returns A `sha512-<base64>` string.
 */
function integrityOf(tarball: string): string {
  return `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`
}

/**
 * Wait before retrying one rate-limited npm command.
 * @param command - the npm command and the package version it names.
 * @param output - combined npm output, for the failure message.
 * @param deadline - the run's rate-limit deadline.
 * @param progress - how many packages the run has published, for the failure message.
 * @returns Resolves after the wait; rejects without waiting when the wait would pass the deadline.
 */
async function waitOutRateLimit(command: string, output: string, deadline: RateLimitDeadline, progress: string): Promise<void> {
  const wait = deadline.nextWait(Date.now())
  if (wait === undefined) {
    throw new Error(
      `${command} is still rate limited at the run's deadline; ${progress}.`
      + ' Dispatch the workflow again later: published versions are skipped.'
      + `\n${output}`,
    )
  }
  console.log(`release publish: ${command} is rate limited by the registry, retrying in ${String(wait / 60_000)} min`)
  await sleep(wait)
}

/**
 * Ask the registry whether a version exists, and with what integrity. A
 * rate-limited read is retried while the wait ends before the run's deadline.
 * @param name - package name.
 * @param version - package version.
 * @param deadline - the run's rate-limit deadline.
 * @param progress - how many packages the run has published, for the failure message.
 * @returns The registry state for that version.
 */
async function registryState(
  name: string,
  version: string,
  deadline: RateLimitDeadline,
  progress: string,
): Promise<RegistryState> {
  const command = `npm view ${name}@${version}`
  let result = attempt('npm', ['view', `${name}@${version}`, 'dist.integrity', '--json'])
  while (result.status !== 0) {
    const output = `${result.stdout}${result.stderr}`
    if (output.includes('E404') || output.includes('404 Not Found')) return { kind: 'absent' }
    if (classifyPublishFailure(output) !== 'rate-limited') throw new Error(`${command} failed:\n${output}`)
    await waitOutRateLimit(command, output, deadline, progress)
    result = attempt('npm', ['view', `${name}@${version}`, 'dist.integrity', '--json'])
  }
  const parsed: unknown = JSON.parse(result.stdout)
  if (typeof parsed !== 'string' || parsed === '') {
    throw new Error(`registry reported no dist.integrity for ${name}@${version}`)
  }
  return { kind: 'present', integrity: parsed }
}

/**
 * Publish one tarball, retrying a registry write that did not settle.
 *
 * Every retry re-reads the registry first, because `E409` can answer a write
 * that landed anyway: republishing a version that now exists fails permanently,
 * so the same integrity appearing under the failed attempt counts as success.
 * A rate-limited write is retried while the wait ends before the run's
 * deadline and does not count against `PUBLISH_ATTEMPTS`.
 * @param tarball - absolute tarball path.
 * @param name - package name the tarball declares.
 * @param version - package version the tarball declares.
 * @param deadline - the run's rate-limit deadline.
 * @param progress - how many packages the run has published, for the failure message.
 * @returns Resolves once the registry holds the version with this tarball's integrity.
 */
export async function publishTarball(
  tarball: string,
  name: string,
  version: string,
  deadline: RateLimitDeadline,
  progress: string,
): Promise<void> {
  // A prerelease version never takes the latest dist-tag.
  const tagArgs = version.includes('-') ? ['--tag', 'next'] : []
  let tries = 1
  while (tries <= PUBLISH_ATTEMPTS) {
    // No --access: the sequences do not share one access level, so a
    // command-line flag could not serve both and would override the manifest
    // that does. Each packed manifest decides, and
    // check-workspace-constraints holds every manifest to its sequence's level.
    const result = attemptEchoed('npm', ['publish', tarball, ...tagArgs])
    const output = `${result.stdout}${result.stderr}`
    if (result.status === 0) return

    const settled = await registryState(name, version, deadline, progress)
    if (settled.kind === 'present' && settled.integrity === integrityOf(tarball)) {
      console.log(`release publish: ${name}@${version} landed despite a reported failure, continuing`)
      return
    }
    const failure = classifyPublishFailure(output)
    if (failure === 'rate-limited') {
      await waitOutRateLimit(`npm publish ${name}@${version}`, output, deadline, progress)
      continue
    }
    if (tries === PUBLISH_ATTEMPTS || failure === 'rejected') {
      throw new Error(`npm publish ${name}@${version} failed:\n${output}`)
    }
    const backoff = PUBLISH_SPACING_MS * 2 ** (tries - 1)
    console.log(
      `release publish: ${name}@${version} hit a transient registry failure`
      + ` (attempt ${String(tries)} of ${String(PUBLISH_ATTEMPTS)}), retrying in ${String(backoff)}ms`,
    )
    await sleep(backoff)
    tries += 1
  }
}

/** Publish the family named by `--family` from the directory named by `--from`. */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      family: { type: 'string' },
      from: { type: 'string' },
      'rate-limit-wait-minutes': { type: 'string' },
      'rate-limit-deadline-minutes': { type: 'string' },
    },
    allowPositionals: false,
  })
  if (values.family === undefined || values.from === undefined) {
    throw new Error(
      'usage: publish.ts --family <arx|vendor> --from <packed directory>'
      + ' --rate-limit-wait-minutes <n> --rate-limit-deadline-minutes <n>',
    )
  }
  const policy = rateLimitPolicy(values['rate-limit-wait-minutes'], values['rate-limit-deadline-minutes'])
  const deadline = new RateLimitDeadline(policy, Date.now())

  const family = releaseFamily(values.family)
  const directory = resolve(process.cwd(), values.from)

  // Every entry in the order settles as either published or already present, so
  // one counter answers "how far along is this run" for whoever is watching a
  // release that takes minutes per family.
  const order = readPublishOrder(directory)
  const total = String(order.length)
  let published = 0
  let skipped = 0
  for (const [index, filename] of order.entries()) {
    const progress = `[${String(index + 1)}/${total}]`
    const tarball = join(directory, filename)
    const { name, version } = packedIdentity(tarball)
    const settledSoFar = `${String(published)} published and ${String(skipped)} already present before it`
    const state = await registryState(name, version, deadline, settledSoFar)
    if (state.kind === 'present') {
      const local = integrityOf(tarball)
      if (state.integrity !== local) {
        throw new Error(
          `${name}@${version} is already published with different content`
          + `\n  registry: ${state.integrity}\n  packed:   ${local}`
          + '\nBump the version, or investigate why the build is not reproducible.',
        )
      }
      console.log(`release publish: ${progress} ${name}@${version} already published, skipping`)
      skipped += 1
      continue
    }
    // Space out the writes: the gap belongs between publishes, so a run that
    // only skips does not wait at all.
    if (published > 0) await sleep(PUBLISH_SPACING_MS)
    await publishTarball(tarball, name, version, deadline, settledSoFar)
    console.log(`release publish: ${progress} ${name}@${version} published`)
    published += 1
  }

  console.log(
    `release publish: family ${family.id}, ${total} member(s),`
    + ` ${String(published)} published, ${String(skipped)} already present`,
  )
}

if (isEntry(import.meta.url)) await main()
