# Agent Note: The terminate() escalation repeats the group SIGKILL

Status: implemented

## Problem

`terminate()` in `arx-subprocess-local` sent SIGTERM to the process group and, after `graceMs`, one SIGKILL to the group ([issue #301](https://github.com/centurionarx/arx-harness/issues/301)). XNU's `pgrp_iterate` (`bsd/kern/kern_proc.c`) signals a copy of the group's member pids, and `proc_find` skips a process that is still being created, so a child forked during delivery is not signalled. A command still alive after the grace that forks at that moment left a survivor, and `waitForExit()`, which polls group liveness without a bound, waited until that survivor exited on its own. Service disposal awaits `waitForExit()` for every managed handle, so disposal waited too. Linux aborts a fork when the parent has a fatal signal pending, so the race does not occur there. The review of [#298](https://github.com/centurionarx/arx-harness/pull/298) found the defect.

## Decision

- The escalation timer records that the SIGKILL tier ran. From then on, the whole-tree exit observer sends the group SIGKILL again on each 15 ms poll that still finds a live POSIX group, before it sleeps.
- The fork race needs a live member that forks. The first SIGKILL that reaches a member kills it, so it forks nothing more, and a child it already forked is a group member that the next poll signals. Repetition ends at the first poll that finds the group absent, which is also the point where the observer stops all signalling. Each repeated signal follows a liveness probe in the same synchronous step, the guard that the escalation tier already uses against a reused process-group id.
- Windows keeps one `taskkill /PID <pid> /T /F` per tier: `taskkill` walks the tree itself, liveness there is the direct child's, and re-running a synchronous `taskkill` every poll would block the event loop.
- `terminateForHostExit()` keeps one group SIGKILL. It runs while the host process exits and starts no timer or poll, so nothing could repeat the signal, and the macOS fork race remains possible there.

## Alternatives considered

**Send the escalation SIGKILL twice.** A fixed count narrows the window but does not close it: a member descheduled inside `fork` can add its child after the last copy of the member list.

**Bound `waitForExit()` with a timeout.** That would let disposal return while the survivor still runs and would report quiescence that did not happen.

## Consequences

- A surviving group receives one extra `kill(-pgid, SIGKILL)` system call per poll until it is gone; a member that is uninterruptible in the kernel keeps the loop going for as long as it stays alive, as the liveness poll already did.
- The real-process test in `spawn.spec.ts` that escalates a forking, TERM-ignoring shell exercises the race only on macOS, which runs the unit suite in the master Sandbox workflow; the unit test with a simulated `process.kill` pins the repetition on every host.
- The package README's macOS fork-race limitation, added with the [host-exit test note](2026-12-18-host-exit-test-waits-for-a-complete-group.md), now names only host-exit finalization.
