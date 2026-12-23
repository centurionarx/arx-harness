/**
 * Atomic, flushed file replacement, private directory creation, cross-process
 * writer coordination, and verification that only the process user can reach an
 * existing entry.
 * Private Windows files use native protected DACLs, not Node's POSIX mode bits.
 * @module @arx-ai/arx-atomic-write
 */

import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { hostname, uptime } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { linuxIdentity, linuxOwnerIsGone } from './linux-identity.ts'
import { NO_LINUX_IDENTITY, sharesLinuxProcessSpace } from './linux-proc.ts'
import type { LinuxIdentity } from './linux-proc.ts'
import { createDirectoryWin32, openPrivateFileWin32, processStartWin32, publishWin32 } from './win32.ts'
import type { PrivateFileWin32 } from './win32.ts'

export { privateAccessViolation } from './private-access.ts'
export type { PrivateAccessOptions } from './private-access.ts'

/** Filesystem permissions for the replacement and newly created directories. */
export interface WriteFileAtomicOptions {
  /**
   * POSIX inode mode, subject to umask. On Windows, 0600 creates a protected
   * current-user-only DACL before any content; other modes retain Node semantics.
   */
  mode: number
  /**
   * Mode for new parents only, subject to umask on POSIX. Windows 0700 creates
   * protected current-user-only directories. Existing parents are not hardened.
   */
  dirMode?: number
}

function warnDurability(operation: string): void {
  process.emitWarning(
    'atomic-write: replacement committed, but ' + operation + ' failed; crash durability is unconfirmed (no rollback)',
    { code: 'ATOMIC_WRITE_DURABILITY_UNCONFIRMED' },
  )
}

function warnCleanup(): void {
  process.emitWarning('atomic-write: staging cleanup failed; a private temporary file or handle may remain', {
    code: 'ATOMIC_WRITE_CLEANUP_FAILED',
  })
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    if ((await stat(path)).isDirectory()) return true
    throw Object.assign(new Error('atomic-write: parent is not a directory: ' + path), { code: 'ENOTDIR' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function ensureDirectoryWin32(path: string, mode: number | undefined): Promise<void> {
  if (await directoryExists(path)) return
  const parent = dirname(path)
  if (parent === path) {
    throw Object.assign(new Error('atomic-write: filesystem root is unavailable: ' + path), { code: 'ENOENT' })
  }
  await ensureDirectoryWin32(parent, mode)
  const staging = join(parent, '.arx-mkdir-' + randomBytes(12).toString('hex'))
  await createDirectoryWin32(staging, mode === 0o700)
  try {
    await publishWin32(staging, path, false)
  } catch (error) {
    try {
      await rmdir(staging)
    } catch {
      // A failed cleanup must not replace the publication error.
      warnCleanup()
    }
    if ((error as NodeJS.ErrnoException).code === 'EEXIST' && await directoryExists(path)) return
    throw error
  }
}

async function ensureDirectoryPosix(path: string, mode: number | undefined): Promise<void> {
  const firstCreated = await mkdir(path, { recursive: true, ...mode === undefined ? {} : { mode } })
  if (firstCreated === undefined) return
  const stop = dirname(firstCreated)
  // Every newly created ancestor entry must reach its own parent before commit.
  for (let current = dirname(path); ; current = dirname(current)) {
    const handle = await open(current, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (current === stop) return
  }
}

/**
 * Create a directory, and any missing parents, that only the process user can
 * reach. Windows creates each one with a protected current-user-only DACL
 * before it appears at its final path; POSIX creates each one with mode 0700,
 * subject to umask, and does not flush the parent entries. Existing
 * directories are left unchanged, so the caller verifies the result with
 * {@link privateAccessViolation}.
 * @param path - absolute directory path.
 */
export async function ensurePrivateDirectory(path: string): Promise<void> {
  if (process.platform === 'win32') await ensureDirectoryWin32(path, 0o700)
  else await mkdir(path, { recursive: true, mode: 0o700 })
}

/**
 * Publish complete UTF-8 content through an exclusive random sibling. POSIX
 * syncs the file before rename and its open parent directory after rename;
 * Windows flushes the file and uses same-volume write-through replacement.
 * Mode 0600 on Windows requires persistent ACL support and grants only the
 * current process user access, without inheriting a permissive parent DACL.
 *
 * Rejection before publication leaves the target unchanged and attempts staging
 * cleanup. Once renamed, failures of parent sync or close emit the content-free
 * ATOMIC_WRITE_DURABILITY_UNCONFIRMED process warning and resolve: callers must
 * publish committed state, not report rollback. Fulfillment confirms visibility;
 * crash durability additionally requires all flushes to succeed and filesystem
 * support. Existing parents must be durable and trusted against hostile changes.
 * @param filename - final path; a target symlink is replaced, never followed.
 * @param content - complete next file content.
 * @param options - explicit permissions for the replacement and new parents.
 */
export async function writeFileAtomic(filename: string, content: string, options: WriteFileAtomicOptions): Promise<void> {
  const target = resolve(filename)
  const parent = dirname(target)
  const windows = process.platform === 'win32'
  if (windows) await ensureDirectoryWin32(parent, options.dirMode)
  else await ensureDirectoryPosix(parent, options.dirMode)
  const temp = join(parent, '.arx-write-' + randomBytes(12).toString('hex') + '.tmp')
  let directory: FileHandle | undefined
  let file: FileHandle | PrivateFileWin32 | undefined
  let ownedTemp = false
  let committed = false
  try {
    if (!windows) {
      directory = await open(parent, 'r')
      await directory.sync() // Reject unsupported directory syncing before replacing the target.
    }
    file = windows && options.mode === 0o600
      ? await openPrivateFileWin32(temp)
      : await open(temp, 'wx', options.mode)
    ownedTemp = true
    await file.writeFile(content)
    await file.sync()
    await file.close()
    file = undefined
    if (windows) await publishWin32(temp, target, true)
    else await rename(temp, target)
    committed = true
    if (directory !== undefined) {
      try {
        await directory.sync()
      } catch {
        // Publication already changed readers' state; a sync error cannot roll it back.
        warnDurability('parent directory sync')
      }
    }
  } finally {
    if (file !== undefined) {
      try {
        await file.close()
      } catch {
        // Preserve the write, sync, or close failure that triggered cleanup.
        warnCleanup()
      }
    }
    if (ownedTemp && !committed) {
      try {
        await rm(temp, { force: true })
      } catch {
        // Keep the pre-commit error authoritative when staging removal also fails.
        warnCleanup()
      }
    }
    if (directory !== undefined) {
      try {
        await directory.close()
      } catch {
        // Never turn a published replacement into a rejected write.
        if (committed) warnDurability('parent directory close')
        else warnCleanup()
      }
    }
  }
}

/**
 * Whether a failed exclusive create is contention for the lock. On Windows an
 * `EPERM` always is: the system answers the create with `EPERM` while a
 * released lock is still pending deletion, and the lock can finish
 * disappearing before any inspection runs.
 */
async function isLockContention(error: unknown, lockPath: string): Promise<boolean> {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EEXIST') return true
  if (code !== 'EPERM') return false
  if (process.platform === 'win32') return true
  try {
    await lstat(lockPath)
    return true
  } catch {
    // Keep the original EPERM authoritative when lock existence is unproven.
    return false
  }
}

/**
 * The record a writer lock or a takeover guard holds: the process that created
 * it, and what a contender needs to prove that the process is gone. Every
 * Linux field is null outside Linux, and also when the process has no /proc of
 * its own PID namespace or cannot read its boot id, PID namespace, or stat.
 */
interface LockOwner extends LinuxIdentity {
  pid: number
  host: string
  /** `process.platform`; Windows and a WSL distribution can share a host name and a directory. */
  platform: string
  /** Seconds since the epoch at which the host booted, derived from its uptime. */
  bootTime: number
  /**
   * Windows creation time of the process, which tells a reused pid apart; see
   * {@link processStartWin32}. Null outside Windows, when the process could
   * not open or query itself, and in records of releases that did not write
   * it. Bindings that cannot load fail the lock acquisition.
   */
  windowsStart: string | null
  /** Makes every record unique, so a removed record never reappears. */
  nonce: string
}

type LockIdentity = Omit<LockOwner, 'nonce'>

/**
 * How far two derived boot times of one machine may differ, in seconds: the
 * uptime rounds to whole seconds, and a wall-clock correction between two
 * derivations shifts the result. Outside Linux this is the only proof that a
 * record comes from this boot of this machine, so a larger difference counts
 * as another machine.
 */
const BOOT_TIME_TOLERANCE_S = 60

/** This process's identity, read fresh so that a test or a platform change cannot leave it stale. */
async function localIdentity(): Promise<LockIdentity> {
  const bootTime = Math.round(Date.now() / 1000 - uptime())
  const machine = { pid: process.pid, host: hostname(), platform: process.platform, bootTime, windowsStart: null }
  /* v8 ignore next -- the Linux peer reads /proc; linux-identity.ts is measured on the Linux lane. */
  if (process.platform === 'linux') return { ...machine, ...linuxIdentity() }
  if (process.platform === 'win32') return { ...machine, ...NO_LINUX_IDENTITY, windowsStart: await processStartWin32(process.pid) ?? null }
  return { ...machine, ...NO_LINUX_IDENTITY }
}

/** Parse a lock or guard record; undefined for a record this protocol cannot judge. */
function parseOwner(record: string): LockOwner | undefined {
  let value: unknown
  try {
    value = JSON.parse(record)
  } catch {
    // Partially written records do not parse; the pid-only records of earlier releases parse as numbers.
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const owner = value as Partial<Record<keyof LockOwner, unknown>>
  const nullableString = (field: unknown): field is string | null => field === null || typeof field === 'string'
  if (typeof owner.pid !== 'number' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return undefined
  if (typeof owner.host !== 'string' || typeof owner.platform !== 'string' || typeof owner.nonce !== 'string') return undefined
  if (typeof owner.bootTime !== 'number' || !Number.isFinite(owner.bootTime)) return undefined
  const linuxFields = [owner.bootId, owner.pidNamespace, owner.timeNamespace, owner.start]
  if (!linuxFields.every(nullableString)) return undefined
  // Records of releases before the field existed stay judgeable, as owners whose Windows start is unknown.
  const windowsStart = owner.windowsStart ?? null
  if (!nullableString(windowsStart)) return undefined
  return { ...owner, windowsStart } as LockOwner
}

/**
 * Whether `owner` ran in this process's PID space: the same host and
 * platform, and on Linux the same kernel boot and PID and time namespaces, all
 * known; outside Linux, a boot time within {@link BOOT_TIME_TOLERANCE_S}.
 */
function sharesProcessSpace(owner: LockOwner, local: LockIdentity): boolean {
  if (owner.host !== local.host || owner.platform !== local.platform) return false
  /* v8 ignore next -- platform branch; sharesLinuxProcessSpace is pinned with fixed input on every lane. */
  if (process.platform === 'linux') return sharesLinuxProcessSpace(owner, local)
  return Math.abs(owner.bootTime - local.bootTime) <= BOOT_TIME_TOLERANCE_S
}

/**
 * Whether the process that wrote `record` no longer exists. Only a record that
 * shares this process's PID space can prove it: its pid must be absent, on
 * Linux held by a zombie or by a process with a later start, or on Windows
 * held by a process with another creation time, including one this process
 * may not signal. Every other case, including a live process another user
 * owns outside Windows, counts as a live owner.
 */
async function ownerIsGone(record: string): Promise<boolean> {
  const owner = parseOwner(record)
  if (owner === undefined || !sharesProcessSpace(owner, await localIdentity())) return false
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return true
    // Windows denies the signal check for a SYSTEM or protected process; an administrator can still read its creation time.
    if (code !== 'EPERM' || process.platform !== 'win32') return false
  }
  /* v8 ignore next -- the Linux peer reads /proc; linux-identity.ts is measured on the Linux lane. */
  if (process.platform === 'linux') return linuxOwnerIsGone(owner.pid, owner.start)
  if (process.platform === 'win32') return windowsOwnerIsGone(owner.pid, owner.windowsStart)
  return false
}

/**
 * Whether the process that now holds `pid` is not the recorded Windows owner.
 * @param pid - the recorded pid, which `process.kill(pid, 0)` found present or refused with `EPERM`.
 * @param recordedStart - the creation time the record carries; null when unknown.
 * @returns whether the owner is gone; false when either creation time is unknown.
 * @throws when the Windows bindings cannot load or the process handle cannot be closed.
 */
async function windowsOwnerIsGone(pid: number, recordedStart: string | null): Promise<boolean> {
  if (recordedStart === null) return false
  const current = await processStartWin32(pid)
  return current !== undefined && current !== recordedStart
}

/**
 * A fresh lock record of this process, unique through its random nonce.
 * @returns the record text, ending in a newline.
 */
async function newRecord(): Promise<string> {
  return `${JSON.stringify({ ...await localIdentity(), nonce: randomBytes(8).toString('hex') })}\n`
}

/**
 * Exclusively create `path` holding `record`. A record whose write fails is
 * removed, so a full disk cannot leave an empty record that no contender
 * could ever judge.
 */
async function createRecord(path: string, record: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600)
  let failure: { error: unknown } | undefined
  try {
    await handle.writeFile(record)
  } catch (error) {
    failure = { error }
  }
  try {
    await handle.close()
  } catch (error) {
    // Network filesystems report a full disk or quota at close, after the write returned.
    failure ??= { error }
  }
  if (failure === undefined) return
  try {
    await rm(path, { force: true })
  } catch {
    // The write or close failure stays the reported error; the record left behind needs the operator.
    warnCleanup()
  }
  throw failure.error
}

/** The record at `path`; undefined when it is gone or, on Windows, pending deletion. */
async function readRecord(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'EPERM') return undefined
    throw error
  }
}

/**
 * Remove the lock or guard at `path` when its owner is gone. Contenders that
 * observed the same record race to create one guard named after it; the
 * winner re-reads the record and removes it only if it is unchanged, so a
 * lock that a live writer created in the meantime survives. A guard whose
 * own creator died is removed the same way.
 * @param path - the lock or guard to inspect.
 * @returns whether this call removed the record it observed.
 */
async function removeIfOwnerGone(path: string): Promise<boolean> {
  const observed = await readRecord(path)
  if (observed === undefined || !await ownerIsGone(observed)) return false
  const guard = `${path}.takeover-${createHash('sha256').update(observed).digest('hex').slice(0, 16)}`
  try {
    await createRecord(guard, await newRecord())
  } catch (error) {
    if (!await isLockContention(error, guard)) throw error
    await removeIfOwnerGone(guard)
    return false
  }
  try {
    if (await readRecord(path) !== observed) return false
    await rm(path, { force: true })
    return true
  } finally {
    await rm(guard, { force: true })
  }
}

/**
 * Retry cadence for a contended lock. These stay robustness invariants of the
 * cross-process write protocol rather than deployment tunables: they govern how
 * often a contender asks, which no caller has a reason to vary.
 */
const LOCK_RETRY_INITIAL_MS = 20
const LOCK_RETRY_MAX_MS = 200

/**
 * How long a contender waits when the caller states no limit — sized for the
 * render-and-rename cycle every call site had when this package was written.
 * Expiry fails the contender rather than guessing whether the existing lock
 * still has an owner. How long is *worth* waiting is a property of the
 * operation the lock holder runs, which is why {@link FileLockOptions.waitMs}
 * exists; the value here is the floor for an operation that does file work
 * alone.
 */
const DEFAULT_LOCK_WAIT_MS = 2_000

/** Options for one {@link withFileLock} acquisition. */
export interface FileLockOptions {
  /**
   * Maximum time to wait for the lock, in milliseconds. State one when the
   * holder's operation legitimately runs longer than file work — a credential
   * mutation that refreshes a token performs a network round trip while
   * holding the lock, and leaving the default in place would fail every other
   * writer of the same file for the duration. Waiting is productive: a
   * contender that acquires the lock afterwards re-reads the committed state.
   */
  waitMs?: number
}

/** The process named in a writer lock that a live owner holds. */
export interface FileLockHolder {
  pid: number
  host: string
  /**
   * Whether the record is a lease that this copy of the package holds in
   * this process through {@link acquireFileLease}, including one it is still
   * creating and one whose release failed. A record with this process's pid
   * and host but written by another process, as before a container restart,
   * is not; nor is a lease that another copy of the package in this process
   * holds.
   */
  thisProcess: boolean
}

/**
 * The records of the leases this copy of the package holds in this process,
 * compared whole so their unique nonces identify them. A record joins the set
 * before its exclusive create and leaves it when that create fails, or when
 * its release removed it or found the lock missing or holding another record.
 */
const leasedRecords = new Set<string>()

/**
 * {@link acquireFileLease} found the lock held by a process that is not
 * provably gone. `holder` is undefined when the record cannot be parsed, as
 * while its creator is still writing it.
 */
export class FileLockHeldError extends Error {
  /** The lock file that holds the record. */
  readonly lockPath: string
  /** The recorded owner, when the record parses. */
  readonly holder: FileLockHolder | undefined

  /**
   * @param lockPath - the lock file that holds the record.
   * @param holder - the recorded owner, when the record parses.
   * @param options - the failed takeover, when one failed.
   */
  constructor(lockPath: string, holder: FileLockHolder | undefined, options?: ErrorOptions) {
    const owner = holder === undefined ? 'a process whose record is unreadable' : `process ${holder.pid} on host "${holder.host}"`
    super(`atomic-write: the writer lock at ${lockPath} is held by ${owner}`, options)
    this.name = 'FileLockHeldError'
    this.lockPath = lockPath
    this.holder = holder
  }
}

/**
 * Whether a lease contender reports the lock held at once: its record is
 * readable, no takeover of it failed, and its owner is not provably gone.
 */
async function heldByLiveOwner(record: string | undefined, takeoverFailed: boolean): Promise<boolean> {
  return record !== undefined && !takeoverFailed && !await ownerIsGone(record)
}

/**
 * Whether a refusal may still name the observed `record`: it is unreadable, a
 * lease of this process, or still in the lock. A record outside
 * {@link leasedRecords} that the lock no longer holds was released while it
 * was judged, by this process or another, so the contender backs off as for a
 * vanished record.
 */
async function stillObserved(lockPath: string, record: string | undefined): Promise<boolean> {
  if (record === undefined || leasedRecords.has(record)) return true
  try {
    return await readRecord(lockPath) === record
  } catch {
    // A re-read that fails, as during a Windows sharing violation, leaves the record last observed.
    return true
  }
}

/**
 * Create the lock record at `lockPath`. A record whose owner is provably gone
 * is removed and the create retried at once; a takeover that cannot read or
 * remove a record backs off like contention. With `failOnLiveOwner`, a
 * readable record of an owner that is not provably gone throws
 * {@link FileLockHeldError} at once; a dead owner's record whose takeover
 * failed or lost to another contender's guard, and a record that cannot be
 * read, back off and throw it at the deadline; a record that vanished or,
 * on Windows, is pending deletion, including one released while its owner
 * was judged, backs off. Contention backs off exponentially until `waitMs`
 * elapses; a contender whose last create failed with `EPERM` then rethrows
 * it, so a permission failure surfaces with its code, and any other
 * contender fails with a timed-out error that carries the last takeover
 * failure as `cause`.
 * @returns the record written.
 */
async function takeLock(lockPath: string, waitMs: number, failOnLiveOwner: boolean): Promise<string> {
  const deadline = Date.now() + waitMs
  let delay = LOCK_RETRY_INITIAL_MS
  let lastTakeoverError: { error: unknown } | undefined
  for (;;) {
    const created = await newRecord()
    // A lease's record joins the set before a contender can read it, so a contender in this process never sees it as foreign.
    if (failOnLiveOwner) leasedRecords.add(created)
    try {
      await createRecord(lockPath, created)
      return created
    } catch (error) {
      leasedRecords.delete(created)
      if (!await isLockContention(error, lockPath)) throw error
      try {
        if (await removeIfOwnerGone(lockPath)) continue
        lastTakeoverError = undefined
      } catch (takeoverError) {
        // A record that cannot be read or removed now (another user's lock, a busy or stale file) may be later.
        lastTakeoverError = { error: takeoverError }
      }
      const expired = Date.now() >= deadline
      if (failOnLiveOwner) {
        let record: string | undefined
        let unreadable = false
        try {
          record = await readRecord(lockPath)
        } catch (readError) {
          // A record unreadable now, as during a Windows sharing violation, may be readable later.
          lastTakeoverError = { error: readError }
          unreadable = true
        }
        // A dead owner's record outlives a takeover that failed, as while a scanner holds it open,
        // or that another contender's guard holds; both settle, so only a live owner fails at once.
        const liveOwner = await heldByLiveOwner(record, lastTakeoverError !== undefined)
        const refused = (liveOwner || ((record !== undefined || unreadable) && expired)) && await stillObserved(lockPath, record)
        if (refused) {
          const owner = record === undefined ? undefined : parseOwner(record)
          const thisProcess = record !== undefined && leasedRecords.has(record)
          throw new FileLockHeldError(lockPath, owner && { pid: owner.pid, host: owner.host, thisProcess },
            lastTakeoverError && { cause: lastTakeoverError.error })
        }
      }
      if (expired) {
        throw (error as NodeJS.ErrnoException).code === 'EPERM'
          ? error
          : new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`, lastTakeoverError && { cause: lastTakeoverError.error })
      }
    }
    await new Promise(resolve => setTimeout(resolve, delay))
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
}

/**
 * Hold the cross-process writer lock for `filename` around one operation. The
 * lock is a `wx`-created sibling (`<filename>.lock`) holding its owner's pid,
 * host, and boot, on Linux its PID and time namespaces and start time, and on
 * Windows its creation time;
 * paired with the rename-based commit of {@link writeFileAtomic}, readers stay
 * lock-free and only writers contend. `EEXIST` is contention directly. An
 * `EPERM` is contention on Windows, which reports a lock pending deletion that
 * way, and elsewhere only when a fresh `lstat` confirms the lock path exists.
 * A contender removes a lock whose owner is provably gone and retries at
 * once; a lock from another machine, platform, boot, or namespace, an
 * unparsable record, or the pid-only record of an earlier release never
 * counts as gone. A takeover that cannot read or remove a record backs off
 * like contention, and the timed-out error carries its last failure as
 * `cause`. Other contention backs off exponentially until the deadline; a
 * contender whose last create failed with `EPERM` then rethrows it, so a
 * permission failure surfaces with its code, and any other contender fails
 * with a timed-out error. The parent directory must exist.
 * @param filename - the file whose writers this lock serializes.
 * @param operation - the read-render-commit cycle to run while holding the lock.
 * @param options - acquisition options; omitted waits {@link DEFAULT_LOCK_WAIT_MS}.
 * @returns the operation's result; the lock releases on both outcomes.
 */
export async function withFileLock<T>(
  filename: string,
  operation: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const lockPath = `${filename}.lock`
  await takeLock(lockPath, options?.waitMs ?? DEFAULT_LOCK_WAIT_MS, false)
  try {
    return await operation()
  } finally {
    await rm(lockPath, { force: true })
  }
}

/** The writer lock that {@link acquireFileLease} took, held until released. */
export interface FileLease {
  /**
   * Remove the lock record when it is still the one this lease wrote. A
   * record that another writer created after the lock was removed by other
   * means stays. On Windows, a sharing violation (`EBUSY`, or `EPERM` from
   * the removal), as while a scanner holds the record open, is retried for at
   * most {@link DEFAULT_LOCK_WAIT_MS}; any other failure, those codes on
   * other platforms, and a failure that outlasts the wait reject and leave
   * the lock in place.
   */
  release(): Promise<void>
}

/** Remove the lock at `lockPath` while it still holds `record`, retrying a sharing violation as {@link FileLease.release} states. */
async function removeOwnRecord(lockPath: string, record: string): Promise<void> {
  const deadline = Date.now() + DEFAULT_LOCK_WAIT_MS
  let delay = LOCK_RETRY_INITIAL_MS
  for (;;) {
    try {
      if (await readRecord(lockPath) === record) await rm(lockPath, { force: true })
      leasedRecords.delete(record)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // On POSIX these codes mean an immutable file, a sticky directory, or a mount point, which waiting does not clear.
      if (process.platform !== 'win32' || (code !== 'EBUSY' && code !== 'EPERM') || Date.now() >= deadline) throw error
    }
    await new Promise(resolve => setTimeout(resolve, delay))
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS)
  }
}

/**
 * Take the cross-process writer lock for `filename` and hold it across
 * operations until {@link FileLease.release}. It is the lock
 * {@link withFileLock} takes, with the same record and the same takeover of a
 * lock whose owner is provably gone, so the next contender takes over the
 * lease of a crashed holder. A lock whose owner is not provably gone throws
 * {@link FileLockHeldError} at once instead of waiting, because a lease stays
 * held for as long as its owner works. A record that vanished or, on Windows,
 * is pending deletion, including one released while its owner was judged, is
 * retried for at most {@link DEFAULT_LOCK_WAIT_MS}; a dead owner's record whose
 * takeover failed or lost to another contender's guard, and a record that
 * cannot be read, are retried within the same wait and then throw
 * {@link FileLockHeldError}, with the last failure as `cause` when the last
 * attempt failed. A record that keeps vanishing or, on Windows, stays pending
 * deletion until then ends like {@link withFileLock}: with its `EPERM` when the
 * last create failed with one, otherwise with a timed-out `Error`. The parent
 * directory must exist.
 * @param filename - the file whose writers this lease excludes.
 * @returns the held lease.
 */
export async function acquireFileLease(filename: string): Promise<FileLease> {
  const lockPath = `${filename}.lock`
  const record = await takeLock(lockPath, DEFAULT_LOCK_WAIT_MS, true)
  return { release: () => removeOwnRecord(lockPath, record) }
}
