/**
 * Cross-process writer leases for JSONL session logs. A backend instance
 * holds a session's lease while a preparation or a published Session in this
 * process needs it, until a disposed Session's final events are durable, and
 * otherwise only for the duration of one write.
 * @module @arx-ai/arx-session-persistence-jsonl/lease
 */

import { acquireFileLease, FileLockHeldError, type FileLease } from '@arx-ai/arx-atomic-write'
import type { SessionId } from '@arx-ai/arx-session'

/**
 * Why a backend cannot write a session: `held` when another live writer holds
 * the session's lease, `changed` when the stored log no longer ends where this
 * backend's cursor expects, because another writer changed it or a failed
 * write of this backend left bytes behind.
 */
export type SessionLeaseErrorKind = 'held' | 'changed'

/** A backend refused to write a session that another writer owns or changed. */
export class SessionLeaseError extends Error {
  /**
   * @param kind - why the write was refused.
   * @param sessionId - the session whose log was not written.
   * @param lockPath - the lease file for that log.
   * @param message - the refusal, naming the session and the remedy.
   * @param options - the underlying lock failure, when there is one.
   */
  constructor(
    readonly kind: SessionLeaseErrorKind,
    readonly sessionId: SessionId,
    readonly lockPath: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SessionLeaseError'
  }
}

/** The end of a log as this backend left it when a write released the lease. */
export interface LeftLog {
  /** The log's file revision right after the write. */
  readonly revision: string
  /** The seq that continues the log. */
  readonly nextSeq: number
}

/** The lease state of one session id and the facts that decide its release. */
interface LeaseSlot {
  /** The session's log; its lease file is this path plus `.lock`. */
  readonly logPath: string
  lease: FileLease | undefined
  /** Unreleased preparations made through this backend. */
  pins: number
  /** The seq after the last event stored under the held lease, when known. */
  nextSeq: number | undefined
  /** The stored length at which a disposed Session's events are all durable; set only while the lease is held. */
  releaseAt: number | undefined
  /** The log as the last write that released the lease left it. */
  left: LeftLog | undefined
  /**
   * Whether the next write must verify the log: the lease was taken without a
   * cursor, or a write under it was refused by its check or failed.
   */
  unverified: boolean
  /** Queued operations; a slot is forgotten only when none waits on it and it records nothing. */
  pending: number
  /** Serializes acquisition, writes, and release for this id. */
  chain: Promise<void>
}

/** Facts a backend supplies about its sessions and its log files. */
export interface SessionLeaseHooks {
  /** Whether a published Session for `id` exists in this application. */
  isLive(id: SessionId): boolean
  /** The current file revision of the log at `logPath`. */
  revision(logPath: string): Promise<string>
  /** Whether the log at `logPath` exists. */
  exists(logPath: string): Promise<boolean>
  /** Where the log at `logPath` ends, or undefined when it has a torn tail. */
  end(logPath: string): Promise<LeftLog | undefined>
  /** Report a lease that could not be released; the write or refusal it followed reaches its caller separately. */
  warn(message: string): void
}

/** Per-session writer leases of one backend instance. */
export class SessionLeases {
  private readonly slots = new Map<SessionId, LeaseSlot>()

  /** @param hooks - session liveness and log revisions. */
  constructor(private readonly hooks: SessionLeaseHooks) {}

  /**
   * Hold the lease for one preparation, acquiring it when not held. Reads that
   * follow observe a log no other writer changes until the lease is released.
   * @param id - the session being prepared.
   * @param logPath - its stored log.
   * @returns once the lease is held.
   */
  async pin(id: SessionId, logPath: string): Promise<void> {
    await this.run(id, logPath, async (slot) => {
      if (slot.lease === undefined) slot.lease = await this.acquire(id, logPath)
      slot.pins += 1
      slot.releaseAt = undefined
    })
  }

  /**
   * Take the lease of a Session that is already live when this backend loads,
   * as after a hot reload, so no other writer takes it before this backend's
   * first write, and read where the log ends under it. The first write
   * verifies the log against that end, because the coordinator's cursor may
   * come from a read before the lease. A log that does not exist yet is left
   * to its materialization.
   * @param id - the live Session's id.
   * @param logPath - its log.
   * @returns once the lease is held, or at once for an absent log.
   */
  async adopt(id: SessionId, logPath: string): Promise<void> {
    await this.run(id, logPath, async (slot) => {
      if (slot.lease !== undefined || !await this.hooks.exists(logPath)) return
      slot.lease = await this.acquire(id, logPath)
      slot.unverified = true
      slot.left = await this.hooks.end(logPath)
      slot.nextSeq = slot.left?.nextSeq
    })
  }

  /**
   * Record the stored length a completed preparation read under its pin.
   * @param id - the prepared session.
   * @param storedLength - the number of stored events.
   */
  prepared(id: SessionId, storedLength: number): void {
    const slot = this.slots.get(id) as LeaseSlot
    slot.nextSeq = storedLength
  }

  /**
   * End one preparation; the lease is released unless a published Session or
   * another preparation still needs it.
   * @param id - the session whose preparation ended.
   * @returns once the lease is released or kept.
   */
  async unpin(id: SessionId): Promise<void> {
    const { logPath } = this.slots.get(id) as LeaseSlot
    await this.run(id, logPath, async (slot) => {
      slot.pins -= 1
      await this.releaseIfIdle(id, slot)
    })
  }

  /**
   * Run one write under the session's lease. A write that acquires the lease,
   * or that follows a refused or failed write under a kept lease, first runs
   * `verify`, which rejects when the stored log does not end where the write
   * continues it. A refused or failed write keeps the lease, unverified, while
   * a preparation or live Session needs it, and releases it otherwise. After
   * a durable write, the lease is released when no preparation or published
   * Session needs it, recording the log's end for the next acquisition, or
   * when a disposed Session's final events are durable. A release that fails
   * after a write is reported through the warn hook and keeps the lease until
   * a later write releases it or {@link close}.
   * @param id - the session written.
   * @param logPath - its stored log.
   * @param verify - the check of the stored log, given the log's end as the
   *   last releasing write left it; it runs when the lease is acquired or unverified.
   * @param write - the durable write; resolves to the seq after its last event, when known.
   * @returns once the write is durable.
   */
  write(id: SessionId, logPath: string, verify: (left: LeftLog | undefined) => Promise<void>,
    write: () => Promise<number | undefined>): Promise<void> {
    return this.run(id, logPath, async (slot) => {
      if (slot.lease === undefined || slot.unverified) {
        slot.lease ??= await this.acquire(id, logPath)
        try {
          await verify(slot.left)
        } catch (error) {
          slot.left = undefined
          await this.endFailedWrite(id, slot, error)
        }
        slot.unverified = false
      }
      slot.left = undefined
      slot.nextSeq = undefined
      try {
        slot.nextSeq = await write()
      } catch (error) {
        await this.endFailedWrite(id, slot, error)
      }
      try {
        if (slot.releaseAt !== undefined) {
          await this.releaseIfIdle(id, slot)
        } else if (slot.pins === 0 && !this.hooks.isLive(id)) {
          const { nextSeq } = slot
          if (nextSeq !== undefined) slot.left = { revision: await this.hooks.revision(logPath), nextSeq }
          await this.release(slot)
        }
      } catch (error) {
        // The write is durable: failing it would make its caller append the same seqs again.
        this.hooks.warn(`the write to session "${id}" is durable, but releasing its writer lease failed: ${String(error)}`)
      }
    })
  }

  /**
   * Release the lease of a disposed Session once its final events are durable:
   * now when they are, when where the log ends is unknown, or when the lease
   * is unverified, otherwise after the write that stores the last one. A final
   * write that acquires the lease after this call releases it as a write that
   * no Session needs.
   * @param id - the disposed Session's id.
   * @param length - its event count.
   * @returns once the lease is released or its release is scheduled.
   */
  async retire(id: SessionId, length: number): Promise<void> {
    const slot = this.slots.get(id)
    if (slot === undefined) return
    await this.run(id, slot.logPath, async (current) => {
      if (current.lease === undefined) return
      current.releaseAt = length
      await this.releaseIfIdle(id, current)
    })
  }

  /**
   * Release every held lease once its queued operations settle, all sessions
   * at once, so one release that waits out a sharing violation does not
   * delay the others.
   * @returns once every lease is released.
   */
  async close(): Promise<void> {
    const results = await Promise.allSettled([...this.slots].map(([id, { logPath }]) => this.run(id, logPath, async (slot) => {
      if (slot.lease !== undefined) await this.release(slot)
    })))
    const failures: unknown[] = []
    for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
    if (failures.length > 0) throw new AggregateError(failures, 'failed to release JSONL session writer leases')
  }

  /**
   * End a write that its check refused or that failed, rethrowing `error`.
   * The lease stays, unverified, while a preparation or live Session needs
   * it, because a failed write may leave bytes its rollback could not remove;
   * otherwise it is released and the next acquisition verifies the log. A
   * release that fails here is reported through the warn hook, so the caller
   * still receives the typed refusal or the write failure; the kept lease
   * stays unverified.
   */
  private async endFailedWrite(id: SessionId, slot: LeaseSlot, error: unknown): Promise<never> {
    slot.unverified = true
    // Where the log ends is no longer known, so a disposed Session's release does not wait for it.
    slot.nextSeq = undefined
    if (slot.pins > 0 || this.hooks.isLive(id)) throw error
    try {
      await this.release(slot)
    } catch (releaseError) {
      this.hooks.warn(`the writer lease of session "${id}" could not be released after a refused or failed write: ${String(releaseError)}`)
    }
    throw error
  }

  /**
   * Release a held lease that no preparation, published Session, or pending
   * final write needs. When where the log ends is unknown, or the lease is
   * unverified, as after a hot reload whose coordinator never wrote, a final
   * write may still be pending; releasing is safe because that write
   * verifies the log.
   */
  private async releaseIfIdle(id: SessionId, slot: LeaseSlot): Promise<void> {
    if (slot.lease === undefined || slot.pins > 0 || this.hooks.isLive(id)) return
    if (slot.releaseAt !== undefined && slot.nextSeq !== undefined && !slot.unverified
      && slot.nextSeq !== slot.releaseAt) return
    await this.release(slot)
  }

  /**
   * Release the held lease. A failed release keeps it, so a later write or
   * {@link close} tries again, together with its verification state: after a
   * failed write that state already makes the next write verify the log.
   */
  private async release(slot: LeaseSlot): Promise<void> {
    const lease = slot.lease as FileLease
    const { unverified } = slot
    slot.lease = undefined
    slot.unverified = false
    slot.releaseAt = undefined
    try {
      await lease.release()
    } catch (error) {
      slot.lease = lease
      slot.unverified = unverified
      throw error
    }
  }

  /** Acquire the lease file next to the log, refusing a live holder. */
  private async acquire(id: SessionId, logPath: string): Promise<FileLease> {
    try {
      return await acquireFileLease(logPath)
    } catch (error) {
      if (!(error instanceof FileLockHeldError)) throw error
      // A lease of this process: another backend instance holds it, or a release of it failed, as in a closed backend.
      const message = error.holder?.thisProcess === true
        ? `session "${id}" is open for writing by another backend in this process: ${error.message}; close that backend first, or remove the lock file if that backend already closed`
        : `session "${id}" is open for writing in another process: ${error.message}; close it there, or remove the lock file if that process no longer runs`
      throw new SessionLeaseError('held', id, error.lockPath, message, { cause: error })
    }
  }

  /** Queue one operation on the id's slot, and forget the slot when it ends idle. */
  private run<T>(id: SessionId, logPath: string, operation: (slot: LeaseSlot) => Promise<T>): Promise<T> {
    let slot = this.slots.get(id)
    if (slot === undefined) {
      slot = {
        logPath, lease: undefined, pins: 0, nextSeq: undefined, releaseAt: undefined, left: undefined,
        unverified: false, pending: 0, chain: Promise.resolve(),
      }
      this.slots.set(id, slot)
    }
    const owned = slot
    owned.pending += 1
    const result = owned.chain.then(() => operation(owned))
    const settle = (): void => {
      owned.pending -= 1
      if (owned.pending === 0 && owned.lease === undefined && owned.pins === 0 && owned.left === undefined) {
        this.slots.delete(id)
      }
    }
    owned.chain = result.then(settle, settle)
    return result
  }
}
