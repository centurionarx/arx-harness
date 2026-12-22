# Agent Note: A lock acquisition reads its own Linux identity synchronously

Status: implemented

## Problem

A write to a JSONL session log that no Session in the writing process owns takes the [writer lease](../bug-fix/2026-12-03-jsonl-session-writer-lease.md) before the write and releases it afterwards. The isolated project runtime's control process writes every worker session this way, so one agent turn with a tool call takes about six leases. Each lease records the owner's identity ([dead writer note](../bug-fix/2026-11-30-dead-writer-lock-owner-is-taken-over.md)), and on Linux that identity came from three awaited `readFile` calls and two awaited `readlink` calls on `/proc`. One awaited `readFile` opens, stats, reads, and closes in separate thread-pool operations, and each completion waits for the event loop. The reads themselves take microseconds, but in the measurement below these waits made up more than half of the time the per-write lease adds to an agent turn.

## Decision

- `linuxIdentity()` in [`linux-identity.ts`](../../../../packages/util/atomic-write/src/linux-identity.ts) reads `/proc/self/status`, the kernel boot id, `/proc/self/stat`, and the PID and time namespace links with `readFileSync` and `readlinkSync`. The kernel answers these entries from memory, without a disk or network access.
- Every acquisition still reads the identity again. The record's fields, the takeover rules, and the answers when an entry is missing are unchanged, so a lock excludes writers and is taken over exactly as before.
- Reads of another process's stat, which happen only when a contender judges an existing lock, and every operation on the lock file itself stay asynchronous. The lock file can be on a network filesystem.
- [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts) checks that an acquisition records the complete identity and awaits no `/proc` read.

Measured in a Linux container with 4 CPUs on ext4:

| Measurement | Before | After | Without the per-write lease |
| --- | --- | --- | --- |
| Public `append`, idle event loop, median | 1.6 to 1.9 ms | 1.1 to 1.4 ms | not measured |
| Public `append`, event loop busy in 0.2 ms slices, median | 9.2 to 9.9 ms | 4.7 to 5.1 ms | not measured |
| Isolated `read-file` turn, relative median of 8 rounds | 1 | 0.89 | 0.82 |
| Isolated `write-file` turn, relative median of 8 rounds | 1 | 0.87 | 0.83 |

The turns come from a reduced copy of the [native benchmark driver](../../../../examples/owned-project-storage/benchmark-native.ts) with fewer seeded sessions and files. Single rounds ranged from 0.72 to 1.17, so the ratios are estimates.

## Alternatives considered

**Hold the lease for as long as a worker session is open.** It removes the whole per-write cost, about 17 to 18 percent of a turn in the same measurement. If the control process then dies in a container that restarts in a new PID namespace, no contender can prove the holder gone, and every open session stays locked until an operator removes its lock file; a per-write lease leaves an orphan only for a write in progress. Control is also not told when a supervisor restarts or evicts a worker, so no event marks the end of the hold, and another process that writes the session between two turns would be refused.

**Read the identity once per process.** It removes the remaining microseconds, but a process restored from a checkpoint keeps its memory and can have another start time or boot id. A cached identity would then name a dead owner in a live process's lock, and a contender could take the lock over. Reading again keeps every lock acquired after the restore correct. A lock held across the checkpoint still names the old process in either design.

**Also check and record the log revision through the append's own file handle.** It removes two further opens of the log for each write. A prototype with this change and that one measured 0.94 and 0.90 for the two turns in the same rounds, no better than this change alone, so the added handle ownership in the JSONL backend has no measured benefit.

## Consequences

- Each identity read blocks the event loop for five `/proc` reads, about 10 microseconds together, instead of waiting through their thread-pool operations. An uncontended acquisition reads the identity once; a contended attempt reads it again for each record it writes or judges.
- Every `withFileLock` and `acquireFileLease` caller on Linux gets the shorter acquisition. macOS and Windows are unchanged, because they read no `/proc`.
- The lease still costs the creation, check, and removal of the lock file and two revision checks for each write that no Session owns.
