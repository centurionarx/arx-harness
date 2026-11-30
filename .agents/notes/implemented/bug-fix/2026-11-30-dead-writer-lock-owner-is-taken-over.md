# Agent Note: A writer lock whose owner is gone is taken over

Status: implemented

## Problem

`withFileLock` in [`arx-atomic-write`](../../../../packages/util/atomic-write/src/index.ts) serializes the writers of settings and credential documents through a `wx`-created `<file>.lock` sibling that holds the owner's pid. The [settings write-path decision](../architecture/2026-07-30-settings-write-path-integrity.md) made orphan recovery an operator action, because file age cannot tell a crashed owner from a paused live writer. A process killed while holding the lock therefore left it behind, and every later write of that document timed out until someone deleted the lock by hand. Nothing read the recorded pid.

## Decision

- The lock, and every takeover guard, holds a one-line JSON record: `pid`, `host` (`os.hostname()`), `pidNamespace` (the `/proc/self/ns/pid` link on Linux, otherwise null), `start` (the Linux boot id and the process start time from `/proc/<pid>/stat`, otherwise null), and a random `nonce`.
- A contender that finds the lock taken reads the record and treats its owner as gone only when all of these hold:
  - the record parses;
  - its host and PID namespace equal the contender's;
  - `process.kill(pid, 0)` fails with `ESRCH`, or the pid exists but its current start differs from the recorded one.
- Every other case counts as a live owner, including `EPERM` (a process another user owns), an unknown start, a partially written record, and the bare-pid record of earlier releases. Age never counts.
- To remove a dead owner's lock, a contender creates a guard `<lock>.takeover-<hash of the record>` with `wx`. Only the winner re-reads the lock and removes it if the record is unchanged, then deletes the guard and retries the create at once. Losers check whether the guard's own creator is gone, remove such a guard the same way, and back off.
- The nonce makes every record unique, so a removed record never reappears and a late guard winner finds a changed record and leaves it.
- Evidence in [atomic-write.spec.ts](../../../../packages/util/atomic-write/tests/atomic-write.spec.ts):
  - a separate Node process takes the lock and is killed with `SIGKILL`; the next writer acquires it, which times out on the earlier source;
  - a live holder in another process keeps its lock;
  - the cases that must not count as gone keep their lock;
  - a reused pid on Linux is taken over;
  - four concurrent contenders over one dead lock never overlap;
  - an orphaned guard is removed;
  - a lock that changes between the check and the removal survives.

## Alternatives considered

**Age-based takeover, or a heartbeat that refreshes the lock.** The earlier decision already rejected age: a debugger pause, a stopped process, or a long event-loop stall would let a second writer in while the first still runs. A heartbeat moves the same failure to a missed refresh.

**Remove the lock directly after the liveness check.** Two contenders that both saw the dead owner would race: the first removes it and creates its own lock, and the second removes that live lock. The guard named after the observed record lets exactly one contender remove exactly that record.

**OS advisory locks (`flock`, `LockFileEx`).** The kernel would release them when the owner dies, but Node has no portable binding, and a native dependency for the two writers of this protocol replaces more than it deletes. The [settings write-path decision](../architecture/2026-07-30-settings-write-path-integrity.md) already rejected `proper-lockfile`.

**Start times on macOS and Windows.** They need `libproc` or `GetProcessTimes` through a native binding. Without them a reused pid counts as live, which keeps the earlier timeout and never admits a second writer.

## Consequences

- A writer killed while holding the lock no longer blocks the document. On Linux the next writer takes the lock over even after the pid was reused. On macOS and Windows it does so while the pid is free.
- Mutual exclusion among live writers is unchanged: no live process on the same host and PID namespace is ever judged gone.
- Some orphaned locks still need an operator, as the [README](../../../../packages/util/atomic-write/README.md#known-limitations-and-deferred-work) lists:
  - locks written by earlier releases;
  - locks written by another host or PID namespace;
  - a crash between creating a lock or takeover guard and writing its record.
- An operator who deletes a lock while a contender is between its re-read and its removal can still let two writers in; the protocol cannot fence manual removal.
