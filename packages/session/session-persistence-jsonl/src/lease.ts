/**
 * Cross-process writer leases for JSONL session logs. One backend instance
 * holds a session's lease from a preparation or its first write until no
 * preparation needs it and the Session it serves is disposed with its final
 * events durable. Writes through the public API with no published Session
 * keep the lease until the backend closes. A disposed Session that this
 * instance never wrote, as after a hot reload, keeps a small release record
 * until the id is written or prepared again.
 * @module @arx-ai/arx-session-persistence-jsonl/lease
 */

import { acquireFileLease, FileLockHeldError, type FileLease } from '@arx-ai/arx-atomic-write'
import type { SessionId } from '@arx-ai/arx-session'

/**
 * Why a backend cannot write a session: `held` when another live writer holds
 * the session's lease, `changed` when the stored log no longer ends where this
 * backend's cursor expects because another writer changed it.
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

/** The lease state of one session id and the facts that decide its release. */
interface LeaseSlot {
  /** The session's log; its lease file is this path plus `.lock`. */
  readonly logPath: string
  lease: FileLease | undefined
  /** Unreleased preparations made through this backend. */
  pins: number
  /** The seq after the last event stored under the held lease, when known. */
  nextSeq: number | undefined
  /** The stored length at which a disposed Session's events are all durable. */
  releaseAt: number | undefined
  /** Queued operations; a slot is forgotten only when none waits on it and it holds nothing to release. */
  pending: number
  /** Serializes acquisition, writes, and release for this id. */
  chain: Promise<void>
}

/** Per-session writer leases of one backend instance. */
export class SessionLeases {
  private readonly slots = new Map<SessionId, LeaseSlot>()

  /** @param isLive - whether a published Session for an id exists in this process. */
  constructor(private readonly isLive: (id: SessionId) => boolean) {}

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
   * Run one write under the session's lease. A write that acquires the lease
   * first runs `verify`, which rejects when the stored log does not end where
   * the write continues it; the lease is then released again.
   * @param id - the session written.
   * @param logPath - its stored log.
   * @param verify - the check of the stored log before the first write of a lease.
   * @param write - the durable write; resolves to the seq after its last event, when known.
   * @returns once the write is durable.
   */
  write(id: SessionId, logPath: string, verify: () => Promise<void>,
    write: () => Promise<number | undefined>): Promise<void> {
    return this.run(id, logPath, async (slot) => {
      if (slot.lease === undefined) {
        const lease = await this.acquire(id, logPath)
        slot.lease = lease
        try {
          await verify()
        } catch (error) {
          slot.lease = undefined
          await lease.release()
          throw error
        }
      }
      slot.nextSeq = undefined
      slot.nextSeq = await write()
      if (slot.releaseAt !== undefined) await this.releaseIfIdle(id, slot)
    })
  }

  /**
   * Release the lease of a disposed Session once its final events are durable:
   * now when they are, otherwise after the write that stores the last one,
   * including a final write that acquires the lease after this call. A
   * Session without events never writes, so it leaves nothing to release.
   * @param id - the disposed Session's id.
   * @param logPath - its log.
   * @param length - its event count.
   * @returns once the lease is released or its release is scheduled.
   */
  async retire(id: SessionId, logPath: string, length: number): Promise<void> {
    if (length === 0 && !this.slots.has(id)) return
    await this.run(id, logPath, async (slot) => {
      slot.releaseAt = length
      await this.releaseIfIdle(id, slot)
    })
  }

  /**
   * Release every held lease once its queued operations settle.
   * @returns once every lease is released.
   */
  async close(): Promise<void> {
    const failures: unknown[] = []
    for (const [id, { logPath }] of [...this.slots]) {
      try {
        await this.run(id, logPath, async (slot) => {
          const { lease } = slot
          slot.lease = undefined
          await lease?.release()
        })
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'failed to release JSONL session writer leases')
  }

  /** Release a held lease that no preparation, published Session, or pending final write needs. */
  private async releaseIfIdle(id: SessionId, slot: LeaseSlot): Promise<void> {
    if (slot.lease === undefined || slot.pins > 0 || this.isLive(id)) return
    if (slot.releaseAt !== undefined && slot.nextSeq !== slot.releaseAt) return
    const { lease } = slot
    slot.lease = undefined
    slot.releaseAt = undefined
    await lease.release()
  }

  /** Acquire the lease file next to `logPath`, refusing a live holder. */
  private async acquire(id: SessionId, logPath: string): Promise<FileLease> {
    try {
      return await acquireFileLease(logPath)
    } catch (error) {
      if (!(error instanceof FileLockHeldError)) throw error
      throw new SessionLeaseError('held', id, error.lockPath,
        `session "${id}" is open for writing in another process: ${error.message}; close it there, or remove the lock file if that process no longer runs`,
        { cause: error })
    }
  }

  /** Queue one operation on the id's slot, and forget the slot when it ends idle. */
  private run<T>(id: SessionId, logPath: string, operation: (slot: LeaseSlot) => Promise<T>): Promise<T> {
    let slot = this.slots.get(id)
    if (slot === undefined) {
      slot = { logPath, lease: undefined, pins: 0, nextSeq: undefined, releaseAt: undefined, pending: 0, chain: Promise.resolve() }
      this.slots.set(id, slot)
    }
    const owned = slot
    owned.pending += 1
    const result = owned.chain.then(() => operation(owned))
    const settle = (): void => {
      owned.pending -= 1
      if (owned.pending === 0 && owned.lease === undefined && owned.pins === 0 && owned.releaseAt === undefined) {
        this.slots.delete(id)
      }
    }
    owned.chain = result.then(settle, settle)
    return result
  }
}
