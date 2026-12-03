# Agent Note: One process writes a JSONL session log at a time

Status: implemented

## Problem

The JSONL backend in [`arx-session-persistence-jsonl`](../../../../packages/session/session-persistence-jsonl/src/index.ts) appends each batch by opening the log in append mode, with no exclusion between processes. The [`PersistenceCoordinator`](../../../../packages/session/session-persistence/src/coordinator.ts) serializes the operations of one session and reserves one preparation per id only inside its own backend instance. Two processes that resumed the same session, such as two `arx` processes or a host next to an SDK runtime, each kept their own cursor and appended the same seqs; with zstd compression their frames alternated in one file. The log then failed to load. In the reproduction, two processes resume one stored session and each append a turn, and the next load reports `corrupt session log: seq gap in committed region at line 10 (expected 9, got 7)`.

Three repair and rollback paths made it worse. A failed append truncated the log to the size it had before that write, which also removed a batch another process had appended in between. A reader that found a torn tail truncated it, even when the tail was a frame another process was still writing. A `load()` of a session whose turn was open appended synthetic closers while the owning process was in the middle of that turn.

## Decision

- Each session log has a writer lease: the `<log>.lock` file of [`withFileLock`](../../../../packages/util/atomic-write/src/index.ts), with the same owner record and the same takeover of an owner that is provably gone ([dead writer note](2026-11-30-dead-writer-lock-owner-is-taken-over.md)). `acquireFileLease(filename)` takes that lock and returns a `release()`.
- `acquireFileLease` does not wait for a live holder. A record that remains readable after a failed takeover throws `FileLockHeldError` with the lock path and, when the record parses, the holder's pid and host; a failed takeover is its `cause`. Only a record that vanished or is pending deletion on Windows is retried, within the default lock wait.
- [`SessionLeases`](../../../../packages/session/session-persistence-jsonl/src/lease.ts) keeps one slot per session id in each backend instance and serializes acquisition, writes, and release per id:
  - `prepare()` acquires the lease before the coordinator reads the log and counts the preparation; the wrapped preparation's release ends that count.
  - Every `appendBatch` and `commitRepair` runs under the lease, acquiring it when this instance does not hold it. Materialization acquires it after the session directory exists and before publication.
  - The lease is released when no preparation counts on it, no Session with the id is live in this process, and, for a disposed Session, the stored length has reached that Session's event count, so the coordinator's final drain still writes under the lease. A disposed Session that never acquired the lease leaves its event count in the slot, so a final write that acquires the lease after the disposal releases it.
  - Writes with no published Session and no preparation keep the lease until the backend's `close()`, which the coordinator calls after its dispose drain.
- A write that acquires the lease first checks the stored log. An append requires a log without a torn tail whose event count equals the batch's first seq. A torn-tail repair requires the file revision of the read that produced its marker; the backend records that revision for each marker it returns. A preparation acquires the lease before reading, so its writes need no check.
- A refusal is `SessionLeaseError`, exported by the JSONL package, with `kind: 'held'` when another live holder has the lease and `kind: 'changed'` when another writer changed the log after this backend read it. A failed check releases the lease it acquired.
- `inspect()`, `list`, raw reads, and revision reads take no lease. `load()` commits a due repair, so it needs the lease only then.
- The coordinator is unchanged: the backend owns the lease through its hooks, its `prepare()` override, its `close()`, and its own `session/disposed` listener.
- Evidence:
  - [writer-lease.spec.ts](../../../../packages/session/session-persistence-jsonl/tests/writer-lease.spec.ts) runs two separate Node processes that resume one session. On the earlier source both resume and append, and the log fails to load; now the second resume fails with `kind: 'held'` and the log holds contiguous seqs. A writer killed with `SIGKILL` while holding the session is taken over by the next process.
  - The same file covers, inside one process, a second backend refused until the first closes, a stale cursor, a torn tail that appeared after the read, a stale torn marker, abandoned and published preparations, a Session disposed before or during its final writes, a reloaded backend, and release failures reported as warnings.
  - [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts) covers `acquireFileLease` against a live holder in another process, a crashed holder, an unparsable record, a vanishing record, and a failed takeover.
  - [session-writer-lease.snapshot.ts](../../../../examples/headless-agent/tests/session-writer-lease.snapshot.ts) resumes a held session through the assembled headless app and asserts the error the user sees.

## Alternatives considered

**A short lock around each append.** `withFileLock` around every write stops frames from alternating and keeps a rollback from removing another writer's bytes, but a second writer with a stale cursor would still fail only after the logs diverged, during a turn whose events then stay in memory. A lease taken at `prepare()` refuses the resume before any turn runs, and the check at acquisition still covers writers that never prepared.

**Exclusion in the coordinator for every backend.** The SQLite backend writes through database transactions, and the lease is a property of a file that one process appends to. Keeping it in the JSONL backend leaves the shared coordinator and the SQLite backend unchanged.

**Wait for the holder, as `withFileLock` does.** A lease is held for as long as its owner runs a session, so a wait has no useful bound; an immediate error that names the holder lets the user close that process or remove a lock left by another machine.

**Operating-system advisory locks.** The [dead writer note](2026-11-30-dead-writer-lock-owner-is-taken-over.md) rejected `flock` and `LockFileEx`: Node has no `flock` binding, and the behavior on network filesystems differs per platform.

**Release a lease after every write that no Session owns.** That keeps another process waiting for less time, but every append of the project history store would then create and remove a lock and re-read the log to check its cursor, or the backend would keep a revision record for every session it ever wrote. The history store is the only writer of its private root, so it keeps its leases until it closes.

**Check the cursor on every write.** A held lease already excludes every other writer, so a check is needed only when the lease is acquired.

## Consequences

- A second process can no longer resume or write a session that a live process holds: `prepare()` fails with `SessionLeaseError` before the session is published. A rollback, a torn-tail repair, and repair closers run only while the writer holds the lease, so they change only its own bytes and never a frame another process is writing.
- A crashed holder does not keep its sessions closed: the next writer takes over the lease under the rules of the dead writer note. The orphaned locks that note leaves to an operator also stay closed here, and the error names the lock file; on macOS and Windows a crashed holder whose pid is reused counts as live until that process exits.
- A process that writes sessions through the public API without publishing a Session, as the project history store does, keeps their leases until it closes.
- A `load()` that must commit a repair fails with `kind: 'held'` while another process owns the session; readers use `inspect()`, which writes nothing.
- A disposed Session that a reloaded backend adopted but never wrote keeps one in-memory slot with its event count until the id is written or prepared again.
- Two tests that wrote one session through two live backends in one process changed: the JSONL edge case that appends from a fresh backend now closes the first backend before it, and the agent-loop test of a pending inject resumes a copy of the log, as after a crash of the first process, instead of the log the running first lifecycle still holds.
