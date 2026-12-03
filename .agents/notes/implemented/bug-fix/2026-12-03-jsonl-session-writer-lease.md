# Agent Note: One process writes a JSONL session log at a time

Status: implemented

## Problem

The JSONL backend in [`arx-session-persistence-jsonl`](../../../../packages/session/session-persistence-jsonl/src/index.ts) appends each batch by opening the log in append mode, with no exclusion between processes. The [`PersistenceCoordinator`](../../../../packages/session/session-persistence/src/coordinator.ts) serializes the operations of one session and reserves one preparation per id only inside its own backend instance. Two processes that resumed the same session, such as two `arx` processes or a host next to an SDK runtime, each kept their own cursor and appended the same seqs; with zstd compression their frames alternated in one file. The log then failed to load. In the reproduction, two processes resume one stored session and each append a turn, and the next load reports `corrupt session log: seq gap in committed region at line 10 (expected 9, got 7)`.

Three repair and rollback paths made it worse. A failed append truncated the log to the size it had before that write, which also removed a batch another process had appended in between. A reader that found a torn tail truncated it, even when the tail was a frame another process was still writing. A `load()` of a session whose turn was open appended synthetic closers while the owning process was in the middle of that turn.

## Decision

- Each session log has a writer lease: the `<log>.lock` file of [`withFileLock`](../../../../packages/util/atomic-write/src/index.ts), with the same owner record and the same takeover of an owner that is provably gone ([dead writer note](2026-11-30-dead-writer-lock-owner-is-taken-over.md)). `acquireFileLease(filename)` takes that lock and returns a `release()`.
- `acquireFileLease` does not wait for a live holder: a readable record whose owner is not provably gone throws `FileLockHeldError` with the lock path and, when the record parses, the holder's pid and host. A record that vanished or is pending deletion on Windows, and a dead owner's record whose takeover failed or lost to another contender's guard, are retried within the default lock wait; the latter then throws, with the last takeover failure as `cause` when the last attempt failed. `release()` removes the lock only while it holds the record the lease wrote. `withFileLock` shares the acquisition loop and keeps its behavior.
- [`SessionLeases`](../../../../packages/session/session-persistence-jsonl/src/lease.ts) keeps one slot per session id in each backend instance and serializes acquisition, writes, and release per id:
  - `prepare()` acquires the lease before the coordinator reads the log and counts the preparation; the wrapped preparation's release ends that count.
  - Every `appendBatch` and `commitRepair` runs under the lease, acquiring it when this instance does not hold it. Materialization acquires it after the session directory exists and before publication.
  - A disposed Session whose lease is held keeps it until the stored length reaches its event count, so the coordinator's final drain still writes under the lease; when the backend does not know where the log ends, as after a failed write, the lease is released at once and a later write verifies the log.
  - A write that no preparation or live Session needs, such as a public `append`, `materialize`, a repairing `load()`, or a final write that acquires the lease after its Session was disposed, releases the lease when it ends and records the log's revision and next seq. The next acquisition by this backend compares them through one open handle's `fstat`, which revalidates attributes that a network filesystem may cache, and reads the log only when they differ. A torn-tail repair compares its marker's revision the same way.
  - A failed write releases a lease that no preparation or live Session needs; the next writer verifies the log. Under a lease the backend keeps, as for a live Session or after a failed release, the next write also reads the log first, so a retry never appends after bytes a failed rollback left. A release that fails after a durable write is logged as a warning and keeps the lease until a later write releases it or `close()`, because failing the durable write would make its caller append the same seqs again.
  - A backend that loads while Sessions are live, as after a hot reload, takes their leases at once and reads where each log ends under the lease.
  - `close()`, which the coordinator calls after its dispose drain, releases every lease.
- A write that acquires the lease, or that follows a failed write under a lease the backend kept, first checks the stored log. An append requires a log without a torn tail whose event count equals the batch's first seq. A torn-tail repair requires the file revision of the read that produced its marker; the backend records that revision for each marker it returns. A preparation acquires the lease before reading, so its writes need no check until one fails.
- A refusal is `SessionLeaseError`, exported by the JSONL package, with `kind: 'held'` when another live holder has the lease and `kind: 'changed'` when the log no longer ends where this backend continues it, because another writer changed it or a failed write of this backend left bytes behind. A refused or failed write keeps the lease, still to be checked, while a preparation or live Session needs it, and releases it otherwise.
- `inspect()`, `list`, raw reads, and revision reads take no lease. `load()` commits a due repair, so it holds the lease only for that write.
- The coordinator is unchanged: the backend owns the lease through its hooks, its `prepare()` override, its `close()`, and its own `session/disposed` listener.
- Evidence:
  - [writer-lease.spec.ts](../../../../packages/session/session-persistence-jsonl/tests/writer-lease.spec.ts) runs two separate Node processes that resume one session. On the earlier source both resume and append, and the log fails to load; now the second resume fails with `kind: 'held'` and the log holds contiguous seqs. A writer killed with `SIGKILL` while holding the session is taken over by the next process.
  - The same file covers, inside one process, a second backend refused while a preparation holds the session, a public write that releases the lease and the revision check that follows it, a stale cursor, a torn tail that appeared after the read, a stale torn marker, abandoned and published preparations, a Session disposed before or during its final writes, failed writes, a Session disposed while its write is in flight, a reloaded backend that takes and releases a live Session's lease, a lease another writer took during a reload, and release failures reported as warnings, including after a durable write.
  - [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts) covers `acquireFileLease` against a live holder in another process, a crashed holder, an unparsable record, a vanishing record, a takeover that fails once or always, a dead contender's leftover guard, and a release after another writer replaced the record.
  - [session-writer-lease.snapshot.ts](../../../../examples/headless-agent/tests/session-writer-lease.snapshot.ts) resumes a held session through the assembled headless app and asserts the error the user sees.

## Alternatives considered

**A short lock around each append.** `withFileLock` around every write stops frames from alternating and keeps a rollback from removing another writer's bytes, but a second writer with a stale cursor would still fail only after the logs diverged, during a turn whose events then stay in memory. A lease taken at `prepare()` refuses the resume before any turn runs, and the check at acquisition still covers writers that never prepared.

**Exclusion in the coordinator for every backend.** The SQLite backend writes through database transactions, and the lease is a property of a file that one process appends to. Keeping it in the JSONL backend leaves the shared coordinator and the SQLite backend unchanged.

**Wait for the holder, as `withFileLock` does.** A lease is held for as long as its owner runs a session, so a wait has no useful bound; an immediate error that names the holder lets the user close that process or remove a lock left by another machine.

**Operating-system advisory locks.** The [dead writer note](2026-11-30-dead-writer-lock-owner-is-taken-over.md) rejected `flock` and `LockFileEx`: Node has no `flock` binding, and the behavior on network filesystems differs per platform.

**Keep the lease of a write that no Session owns until the backend closes.** It avoids creating and removing a lock per write, but a host that writes through the public API, as the project history store does, would hold a lock for every session it ever touched; after a crash in a container that restarts in a new PID namespace, no process could prove those holders gone. Releasing after each write leaves an orphan only when the process dies during a write. The cost is one record of revision and next seq per such session, the same lifetime as the coordinator's state for that id.

**Park a live Session's lease when the backend closes, for the next instance to claim.** It would close the hot-reload gap entirely, but a parked lease whose Session is disposed while no backend is loaded has nobody to release it, and another application in the same process could claim it. Taking the leases of live Sessions when a backend loads narrows the gap to the reload itself.

**Check the cursor on every write.** A held lease already excludes every other writer, so a check is needed only when the lease is acquired or after a write under it failed.

## Consequences

- A second process can no longer resume or write a session that a live process holds: `prepare()` fails with `SessionLeaseError` before the session is published. A rollback, a torn-tail repair, and repair closers run only while the writer holds the lease, so they change only its own bytes and never a frame another process is writing.
- A crashed holder does not keep its sessions closed: the next writer takes over the lease under the rules of the dead writer note. The orphaned locks that note leaves to an operator also stay closed here, and the error names the lock file; on macOS and Windows a crashed holder whose pid is reused counts as live until that process exits.
- A process that writes sessions through the public API without publishing a Session, as the project history store does, holds each lease only during a write and keeps one small record per session for the next check.
- Between a hot reload's close and load, live Sessions hold no lease; a writer that takes one then makes the live Session's next write fail with `SessionLeaseError` instead of writing over it.
- A `load()` that must commit a repair fails with `kind: 'held'` while another process owns the session; readers use `inspect()`, which writes nothing.
- The agent-loop test of a pending inject resumed a session in a second application while the first still held it live; it now resumes a copy of the log, as after a crash of the first process.
